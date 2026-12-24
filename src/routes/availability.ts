import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { findSlots, mergeRanges, type Range } from '../availability.ts';
import type { Context } from '../context.ts';
import { ApiError } from '../errors.ts';
import * as schemas from '../schemas.ts';

const DAY_MS = 24 * 3600_000;
type Participant = { user_id?: string | undefined; account_id?: string | undefined; calendar_id?: string | undefined };

const toIso = ({ start, end }: Range) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
const dataAsOf = z.string().describe('When the least recently synced calendar involved was last synced');

export const availabilityRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.post(
    '/free-busy',
    {
      schema: {
        tags: ['Availability'],
        summary: 'Get busy times',
        body: schemas.freeBusyRequest,
        response: { 200: z.object({ data: z.array(z.object({ busy: z.array(schemas.interval) })), data_as_of: dataAsOf }) },
      },
    },
    async ({ body }) => {
      const range = { start: Date.parse(body.start), end: Date.parse(body.end) };
      const { busy, asOf } = await loadBusy(body.participants, range, 0);
      const clipped = busy.map((ranges) => ranges.map(({ start, end }) => ({ start: Math.max(start, range.start), end: Math.min(end, range.end) })));
      return { data: clipped.map((ranges) => ({ busy: ranges.map(toIso) })), data_as_of: asOf };
    },
  );

  app.post(
    '/availability',
    {
      schema: {
        tags: ['Availability'],
        summary: 'Find times when everyone is free',
        description: "Fails instead of guessing: if any participant's calendar isn't ready or needs reconnecting, you get a 409 saying which.",
        body: schemas.availabilityRequest,
        response: { 200: z.object({ data: z.array(schemas.interval), data_as_of: dataAsOf }) },
      },
    },
    async ({ body }) => {
      const range = { start: Date.parse(body.start), end: Date.parse(body.end) };
      const margin = Math.max(body.buffer_before_minutes, body.buffer_after_minutes) * 60_000;
      const { busy, asOf } = await loadBusy(body.participants, range, margin);
      const slots = findSlots({
        range,
        participants: body.participants.map(({ working_hours }, index) => ({ busy: busy[index]!, workingHours: working_hours })),
        durationMinutes: body.duration_minutes,
        intervalMinutes: body.interval_minutes,
        bufferBeforeMinutes: body.buffer_before_minutes,
        bufferAfterMinutes: body.buffer_after_minutes,
        timezone: body.timezone,
        limit: body.limit,
      });
      return { data: slots.map(toIso), data_as_of: asOf };
    },
  );

  async function loadBusy(participants: Participant[], range: Range, margin: number): Promise<{ busy: Range[][]; asOf: string }> {
    const now = Date.now();
    if (range.start < now - ctx.config.SYNC_PAST_DAYS * DAY_MS || range.end > now + ctx.config.SYNC_FUTURE_DAYS * DAY_MS) {
      throw new ApiError(422, 'outside_sync_window', `Only ${ctx.config.SYNC_PAST_DAYS} days back and ${ctx.config.SYNC_FUTURE_DAYS} days ahead are synced`);
    }

    type Row = { participant: number; account_id: string; status: string; calendar_id: string | null; synced: boolean | null; ready: boolean; last_synced_at: Date | null };
    const { rows } = await ctx.db.query<Row>(
      `SELECT p.position AS participant, a.id AS account_id, a.status, c.id AS calendar_id, c.synced, c.last_synced_at,
         c.initial_synced_at IS NOT NULL AS ready
       FROM jsonb_to_recordset($1::jsonb) AS p(position int, user_id text, account_id uuid, calendar_id uuid)
       JOIN accounts a ON a.user_id = p.user_id OR a.id = p.account_id OR a.id = (SELECT account_id FROM calendars WHERE id = p.calendar_id)
       LEFT JOIN calendars c ON c.account_id = a.id AND (p.calendar_id IS NULL OR c.id = p.calendar_id)`,
      [JSON.stringify(participants.map((participant, position) => ({ ...participant, position })))],
    );

    // A calendar we can't vouch for must never look free.
    const problems = participants.flatMap((_, index) => {
      const mine = rows.filter((row) => row.participant === index);
      const used = mine.filter((row) => row.synced);
      const problem = (reason: string, row?: Row) => ({ participant: index, reason, account_id: row?.account_id ?? null, calendar_id: row?.calendar_id ?? null });
      const disconnected = mine.find((row) => row.status !== 'active');
      const listing = mine.find((row) => row.calendar_id === null);
      const syncing = used.find((row) => !row.ready);
      if (mine.length === 0) return problem('not_connected');
      if (disconnected) return problem('needs_reconnect', disconnected);
      if (listing) return problem('first_sync_running', listing);
      if (syncing) return problem('first_sync_running', syncing);
      return used.length === 0 ? problem('no_synced_calendars') : [];
    });
    if (problems.length > 0) throw new ApiError(409, 'participants_not_ready', 'Some calendars are not ready to be checked', problems);

    const used = rows.filter((row) => row.synced);
    const { rows: events } = await ctx.db.query<{ calendar_id: string; starts_at: Date; ends_at: Date }>(
      `SELECT calendar_id, starts_at, ends_at FROM events
       WHERE calendar_id = ANY ($1) AND busy AND kind <> 'master' AND ends_at > $2 AND starts_at < $3`,
      [used.map((row) => row.calendar_id), new Date(range.start - margin), new Date(range.end + margin)],
    );
    const busy = participants.map((_, index) => {
      const calendars = new Set(used.filter((row) => row.participant === index).map((row) => row.calendar_id));
      return mergeRanges(events.filter((event) => calendars.has(event.calendar_id)).map((event) => ({ start: event.starts_at.getTime(), end: event.ends_at.getTime() })));
    });
    return { busy, asOf: new Date(Math.min(...used.map((row) => row.last_synced_at!.getTime()))).toISOString() };
  }
};
