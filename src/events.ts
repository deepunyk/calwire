import { DateTime } from 'luxon';
import { sha256 } from './crypto.ts';
import type { Tx } from './db.ts';
import type { EventChange, EventFields, EventKind, UpsertChange, Window } from './providers/types.ts';
import { emit, type OutgoingEvent } from './webhooks.ts';

export type EventRow = {
  id: string;
  calendar_id: string;
  provider_event_id: string;
  series_id: string | null;
  kind: EventKind;
  starts_at: Date;
  ends_at: Date;
  busy: boolean;
  fields: EventFields;
  hash: string;
  provider_updated_at: Date | null;
};
type NewRow = Omit<EventRow, 'id' | 'calendar_id'>;

export type CalendarRef = { id: string; account_id: string; timezone: string; user_id: string; email: string | null };

const EMPTY: Omit<EventFields, 'start' | 'end'> = {
  title: null,
  description: null,
  location: null,
  allDay: false,
  timezone: null,
  status: 'confirmed',
  busy: true,
  organizer: null,
  attendees: [],
  meetingUrl: null,
  url: null,
};

export function toApiEvent(row: Pick<EventRow, 'id' | 'calendar_id' | 'provider_event_id' | 'series_id' | 'fields'>) {
  const { allDay, meetingUrl, ...fields } = row.fields;
  return {
    id: row.id,
    calendar_id: row.calendar_id,
    provider_event_id: row.provider_event_id,
    series_id: row.series_id,
    ...fields,
    all_day: allDay,
    meeting_url: meetingUrl,
  };
}

type ApplyOptions = {
  window: Window;
  /** Set for a full sync: stored events the snapshot doesn't contain are removed, unless added after it began. */
  snapshotStartedAt?: Date;
  /** The first sync of a calendar is announced once, not event by event. */
  silent?: boolean;
};

/**
 * Applies provider changes to stored events and queues webhooks for the ones that really changed.
 * Safe to replay: a change that matches what is stored does nothing.
 *
 * Returns `incomplete` when a change relies on an event we don't have, which only a full sync can fix.
 */
export async function applyChanges(tx: Tx, calendar: CalendarRef, changes: EventChange[], options: ApplyOptions): Promise<{ incomplete: boolean }> {
  const incoming = mergeById(changes);
  const upserts = [...incoming.values()].filter((change): change is UpsertChange => !change.deleted);
  const stored = await loadRelated(tx, calendar.id, incoming, upserts);
  const next = new Map<string, NewRow>();
  const removed = new Set<string>();
  let incomplete = false;

  // Masters go first: Outlook sends occurrences with little more than an ID and times, and the rest comes from the series.
  const ordered = [...upserts.filter((change) => change.kind === 'master'), ...upserts.filter((change) => change.kind !== 'master')];
  for (const change of ordered) {
    const existing = stored.get(change.id);
    const updatedAt = change.updatedAt ? new Date(change.updatedAt) : null;
    // An API write can be stored while an older snapshot is still being fetched. The newer version stays.
    if (existing?.provider_updated_at && updatedAt && updatedAt < existing.provider_updated_at) continue;

    const sparse = change.kind === 'occurrence' && change.fields.title === undefined;
    const master = sparse && change.seriesId ? (next.get(change.seriesId) ?? stored.get(change.seriesId)) : undefined;
    if (sparse && !master) incomplete = true;
    const fields = { ...EMPTY, ...existing?.fields, ...(master && inherited(master.fields)), ...change.fields };
    if (!fields.start || !fields.end) {
      incomplete = true;
      continue;
    }
    const row = buildRow(calendar, change, fields as EventFields, updatedAt ?? existing?.provider_updated_at ?? null);
    // A series can start long before the window, so its master is always kept.
    if (row.kind !== 'master' && !(row.ends_at > options.window.start && row.starts_at < options.window.end)) removed.add(change.id);
    else next.set(change.id, row);
  }

  // Renaming a series only reports the master, so pass its new details on to the stored occurrences.
  for (const row of stored.values()) {
    if (row.kind !== 'occurrence' || !row.series_id || incoming.has(row.provider_event_id)) continue;
    const master = next.get(row.series_id);
    if (master?.kind !== 'master') continue;
    const fields = { ...row.fields, ...inherited(master.fields) };
    next.set(row.provider_event_id, buildRow(calendar, { id: row.provider_event_id, kind: row.kind, seriesId: row.series_id }, fields, row.provider_updated_at));
  }

  for (const change of incoming.values()) if (change.deleted) removed.add(change.id);
  // Deleting a series may only name the series.
  for (const row of stored.values()) if (row.series_id && removed.has(row.series_id)) removed.add(row.provider_event_id);
  for (const id of removed) next.delete(id);

  const outgoing: OutgoingEvent[] = [];
  const announce = (type: 'event.created' | 'event.updated' | 'event.deleted', row: EventRow) => {
    if (options.silent || row.kind === 'master') return;
    outgoing.push({ type, data: { account_id: calendar.account_id, user_id: calendar.user_id, calendar_id: calendar.id, event: toApiEvent(row) } });
  };

  const writes = [...next.values()].filter((row) => {
    const existing = stored.get(row.provider_event_id);
    return existing?.hash !== row.hash || existing.provider_updated_at?.getTime() !== row.provider_updated_at?.getTime();
  });
  for (const row of await upsertRows(tx, calendar.id, writes)) {
    const existing = stored.get(row.provider_event_id);
    if (!existing) announce('event.created', row);
    else if (existing.hash !== row.hash) announce('event.updated', row);
  }

  const { rows: deleted } = await tx.query<EventRow>(
    `DELETE FROM events WHERE calendar_id = $1 AND (
       provider_event_id = ANY ($2)
       OR ($3::timestamptz IS NOT NULL AND created_at < $3 AND NOT provider_event_id = ANY ($4))
     ) RETURNING *`,
    [calendar.id, [...removed], options.snapshotStartedAt ?? null, options.snapshotStartedAt ? [...incoming.keys()] : []],
  );
  for (const row of deleted) {
    // Events that only aged out of the window weren't deleted by anyone.
    if (removed.has(row.provider_event_id) || (row.ends_at > options.window.start && row.starts_at < options.window.end)) announce('event.deleted', row);
  }
  await emit(tx, outgoing);
  return { incomplete };
}

/** The same event can appear several times in one round. Later entries win, field by field. */
function mergeById(changes: EventChange[]): Map<string, EventChange> {
  const merged = new Map<string, EventChange>();
  for (const change of changes) {
    const previous = merged.get(change.id);
    merged.set(change.id, previous && !previous.deleted && !change.deleted ? { ...change, fields: { ...previous.fields, ...change.fields } } : change);
  }
  return merged;
}

async function loadRelated(tx: Tx, calendarId: string, incoming: Map<string, EventChange>, upserts: UpsertChange[]): Promise<Map<string, EventRow>> {
  const ids = [...incoming.keys()];
  const seriesIds = [...new Set(upserts.flatMap((change) => change.seriesId ?? []))];
  const { rows } = await tx.query<EventRow>(
    `SELECT * FROM events WHERE calendar_id = $1 AND (provider_event_id = ANY ($2) OR series_id = ANY ($3))`,
    [calendarId, [...ids, ...seriesIds], ids],
  );
  return new Map(rows.map((row) => [row.provider_event_id, row]));
}

function inherited({ start: _start, end: _end, ...rest }: EventFields): Omit<EventFields, 'start' | 'end'> {
  return rest;
}

function buildRow(calendar: CalendarRef, change: Pick<UpsertChange, 'id' | 'kind' | 'seriesId'>, input: EventFields, updatedAt: Date | null): NewRow {
  const own = calendar.email?.toLowerCase();
  const fields: EventFields = {
    ...input,
    // An occurrence that inherits "all day" arrives with midnight instants.
    start: input.allDay ? input.start.slice(0, 10) : input.start,
    end: input.allDay ? input.end.slice(0, 10) : input.end,
    attendees: input.attendees.map((attendee) => ({ ...attendee, self: attendee.self || attendee.email.toLowerCase() === own })),
  };
  // All-day events have no time zone of their own. They block the day where the calendar lives.
  const instant = (value: string) => (fields.allDay ? DateTime.fromISO(value, { zone: calendar.timezone }).toJSDate() : new Date(value));
  const identity = { kind: change.kind, series_id: change.seriesId };
  return {
    ...identity,
    provider_event_id: change.id,
    starts_at: instant(fields.start),
    ends_at: instant(fields.end),
    busy: fields.busy,
    fields,
    hash: sha256(JSON.stringify([identity, Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1))])),
    provider_updated_at: updatedAt,
  };
}

async function upsertRows(tx: Tx, calendarId: string, rows: NewRow[]): Promise<EventRow[]> {
  if (rows.length === 0) return [];
  const result = await tx.query<EventRow>(
    `INSERT INTO events (calendar_id, provider_event_id, series_id, kind, starts_at, ends_at, busy, fields, hash, provider_updated_at)
     SELECT $1, r.* FROM jsonb_to_recordset($2::jsonb)
       AS r(provider_event_id text, series_id text, kind text, starts_at timestamptz, ends_at timestamptz, busy boolean, fields jsonb, hash text, provider_updated_at timestamptz)
     ON CONFLICT (calendar_id, provider_event_id) DO UPDATE SET
       series_id = excluded.series_id, kind = excluded.kind, starts_at = excluded.starts_at, ends_at = excluded.ends_at, busy = excluded.busy,
       fields = excluded.fields, hash = excluded.hash, provider_updated_at = excluded.provider_updated_at, updated_at = now()
     RETURNING *`,
    [calendarId, JSON.stringify(rows)],
  );
  return result.rows;
}
