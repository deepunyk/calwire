import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Context } from '../context.ts';
import { transaction } from '../db.ts';
import { ApiError, notFound } from '../errors.ts';
import { applyChanges, toApiEvent, type CalendarRef, type EventRow } from '../events.ts';
import type { EventChange, EventInput } from '../providers/types.ts';
import * as schemas from '../schemas.ts';
import { requestSync } from '../sync.ts';
import { withToken } from '../tokens.ts';

type Target = CalendarRef & { provider_calendar_id: string; can_write: boolean; synced: boolean; window_start: Date | null; window_end: Date | null };
const TARGET = `SELECT c.*, a.user_id, a.email FROM calendars c JOIN accounts a ON a.id = c.account_id`;

export const eventRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.get(
    '/events',
    {
      schema: {
        tags: ['Events'],
        summary: 'List events in a time range',
        description: 'Recurring events are returned as individual occurrences. Answered from the synced copy, without calling the provider.',
        querystring: z
          .object({
            user_id: z.string().optional(),
            account_id: z.uuid().optional(),
            calendar_id: z.uuid().optional(),
            start: schemas.instant,
            end: schemas.instant,
            limit: z.coerce.number().int().min(1).max(1000).default(200),
            cursor: z.string().optional(),
          })
          .refine((query) => query.user_id ?? query.account_id ?? query.calendar_id, 'user_id, account_id or calendar_id is required'),
        response: { 200: z.object({ data: z.array(schemas.event), next_cursor: z.string().nullable() }) },
      },
    },
    async ({ query }) => {
      const after = query.cursor ? decodeCursor(query.cursor) : null;
      const { rows } = await ctx.db.query<EventRow>(
        `SELECT e.* FROM events e JOIN calendars c ON c.id = e.calendar_id JOIN accounts a ON a.id = c.account_id
         WHERE e.kind <> 'master' AND e.ends_at > $1 AND e.starts_at < $2
           AND ($3::text IS NULL OR a.user_id = $3) AND ($4::uuid IS NULL OR a.id = $4) AND ($5::uuid IS NULL OR c.id = $5)
           AND ($6::timestamptz IS NULL OR (e.starts_at, e.id) > ($6, $7::uuid))
         ORDER BY e.starts_at, e.id LIMIT $8`,
        [query.start, query.end, query.user_id ?? null, query.account_id ?? null, query.calendar_id ?? null, after?.startsAt ?? null, after?.id ?? null, query.limit + 1],
      );
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return { data: page.map(toApiEvent), next_cursor: rows.length > query.limit && last ? encodeCursor(last) : null };
    },
  );

  app.get('/events/:id', { schema: { tags: ['Events'], summary: 'Get an event', params: schemas.idParam, response: { 200: schemas.event } } }, async ({ params }) => {
    const { rows } = await ctx.db.query<EventRow>(`SELECT * FROM events WHERE id = $1 AND kind <> 'master'`, [params.id]);
    if (!rows[0]) throw notFound('Event');
    return toApiEvent(rows[0]);
  });

  app.post(
    '/events',
    {
      schema: {
        tags: ['Events'],
        summary: 'Create an event',
        description: 'Send an Idempotency-Key header to make retries safe: the same key never books twice.',
        headers: z.object({ 'idempotency-key': z.string().min(1).max(255).optional() }),
        body: schemas.createEvent,
        response: { 201: schemas.event },
      },
    },
    async ({ body, headers }, reply) => {
      const { rows } = await ctx.db.query<Target>(`${TARGET} WHERE c.id = $1`, [body.calendar_id]);
      const calendar = writable(rows[0]);
      const change = await withToken(ctx, calendar.account_id, (token, provider) =>
        provider.createEvent(token, calendar.provider_calendar_id, toInput(body), headers['idempotency-key'] ?? randomUUID()),
      );
      const saved = await store(calendar, change);
      if (!saved) throw outsideWindow();
      return reply.code(201).send(toApiEvent(saved));
    },
  );

  app.patch(
    '/events/:id',
    {
      schema: {
        tags: ['Events'],
        summary: 'Update an event',
        description: 'Only the fields you send change. For a recurring event this changes one occurrence.',
        params: schemas.idParam,
        body: schemas.updateEvent,
        response: { 200: schemas.event },
      },
    },
    async ({ params, body }) => {
      const { calendar, event } = await loadEvent(params.id);
      const change = await withToken(ctx, calendar.account_id, (token, provider) =>
        provider.updateEvent(token, calendar.provider_calendar_id, event.provider_event_id, toInput(body)),
      );
      const saved = await store(calendar, change);
      if (!saved) throw outsideWindow();
      return toApiEvent(saved);
    },
  );

  app.delete(
    '/events/:id',
    {
      schema: {
        tags: ['Events'],
        summary: 'Delete an event',
        description: 'For a recurring event this deletes one occurrence.',
        params: schemas.idParam,
        response: { 204: z.null() },
      },
    },
    async ({ params }, reply) => {
      const { calendar, event } = await loadEvent(params.id);
      await withToken(ctx, calendar.account_id, (token, provider) => provider.deleteEvent(token, calendar.provider_calendar_id, event.provider_event_id)).catch(
        (error: { kind?: string }) => {
          if (error.kind !== 'not_found') throw error; // already gone is what was asked for
        },
      );
      await store(calendar, { id: event.provider_event_id, deleted: true });
      return reply.code(204).send(null);
    },
  );

  async function loadEvent(id: string): Promise<{ calendar: Target; event: EventRow }> {
    const events = await ctx.db.query<EventRow>(`SELECT * FROM events WHERE id = $1 AND kind <> 'master'`, [id]);
    const event = events.rows[0];
    if (!event) throw notFound('Event');
    const calendars = await ctx.db.query<Target>(`${TARGET} WHERE c.id = $1`, [event.calendar_id]);
    return { calendar: writable(calendars.rows[0]), event };
  }

  /** Saves the provider's answer right away, so the next read sees it without waiting for a sync. */
  async function store(calendar: Target, change: EventChange): Promise<EventRow | undefined> {
    return transaction(ctx.db, async (tx) => {
      await tx.query('SELECT 1 FROM calendars WHERE id = $1 FOR UPDATE', [calendar.id]);
      const window = { start: calendar.window_start ?? new Date(-8.64e15), end: calendar.window_end ?? new Date(8.64e15) };
      await applyChanges(tx, calendar, [change], { window });
      await requestSync(tx, calendar.id);
      const { rows } = await tx.query<EventRow>('SELECT * FROM events WHERE calendar_id = $1 AND provider_event_id = $2', [calendar.id, change.id]);
      return rows[0];
    });
  }
};

function writable(calendar: Target | undefined): Target {
  if (!calendar) throw notFound('Calendar');
  if (!calendar.can_write) throw new ApiError(403, 'read_only_calendar', "This calendar can't be written to");
  if (!calendar.synced) throw new ApiError(409, 'calendar_not_synced', 'Turn syncing on for this calendar first');
  return calendar;
}

const outsideWindow = () =>
  new ApiError(422, 'outside_sync_window', 'The event was saved in the calendar, but its date is outside the synced range, so it has no ID here');

const toInput = ({ all_day, ...input }: z.infer<typeof schemas.updateEvent>): EventInput => ({ ...input, allDay: all_day });

const encodeCursor = (row: EventRow) => Buffer.from(JSON.stringify([row.starts_at.toISOString(), row.id])).toString('base64url');

function decodeCursor(cursor: string): { startsAt: string; id: string } {
  try {
    const [startsAt, id] = z.tuple([z.iso.datetime(), z.uuid()]).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    return { startsAt, id };
  } catch {
    throw new ApiError(400, 'invalid_request', 'cursor is not valid');
  }
}
