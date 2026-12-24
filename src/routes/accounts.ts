import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { providerFor, type Context } from '../context.ts';
import { decrypt } from '../crypto.ts';
import { notFound } from '../errors.ts';
import type { ProviderName } from '../providers/types.ts';
import { account, calendar, idParam, list } from '../schemas.ts';
import { dropSubscriptions, requestSync } from '../sync.ts';
import { tokenContext } from '../tokens.ts';

type AccountRow = {
  id: string;
  user_id: string;
  provider: ProviderName;
  provider_account_id: string;
  email: string | null;
  status: 'active' | 'needs_reconnect';
  refresh_token: string;
  last_error: string | null;
  created_at: Date;
};
type CalendarRow = {
  id: string;
  account_id: string;
  name: string;
  timezone: string;
  is_primary: boolean;
  can_write: boolean;
  synced: boolean;
  initial_synced_at: Date | null;
  last_synced_at: Date | null;
  last_error: string | null;
};

const toAccount = (row: AccountRow) => ({
  id: row.id,
  user_id: row.user_id,
  provider: row.provider,
  email: row.email,
  status: row.status,
  last_error: row.last_error,
  created_at: row.created_at.toISOString(),
});
const toCalendar = (row: CalendarRow) => ({
  id: row.id,
  account_id: row.account_id,
  name: row.name,
  timezone: row.timezone,
  primary: row.is_primary,
  can_write: row.can_write,
  synced: row.synced,
  ready: row.initial_synced_at !== null,
  last_synced_at: row.last_synced_at?.toISOString() ?? null,
  last_error: row.last_error,
});

export const accountRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.get(
    '/accounts',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'List connected accounts',
        querystring: z.object({ user_id: z.string().optional(), after: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }),
        response: { 200: list(account) },
      },
    },
    async ({ query }) => {
      const { rows } = await ctx.db.query<AccountRow>(
        'SELECT * FROM accounts WHERE ($1::text IS NULL OR user_id = $1) AND ($2::uuid IS NULL OR id > $2) ORDER BY id LIMIT $3',
        [query.user_id ?? null, query.after ?? null, query.limit],
      );
      return { data: rows.map(toAccount) };
    },
  );

  app.get('/accounts/:id', { schema: { tags: ['Accounts'], summary: 'Get an account', params: idParam, response: { 200: account } } }, async ({ params }) => {
    const { rows } = await ctx.db.query<AccountRow>('SELECT * FROM accounts WHERE id = $1', [params.id]);
    if (!rows[0]) throw notFound('Account');
    return toAccount(rows[0]);
  });

  app.delete(
    '/accounts/:id',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Disconnect an account',
        description: 'Deletes its calendars, events and tokens. Nothing changes in the calendar itself.',
        params: idParam,
        response: { 204: z.null() },
      },
    },
    async ({ params }, reply) => {
      const calendars = await ctx.db.query<{ id: string }>('SELECT id FROM calendars WHERE account_id = $1', [params.id]);
      for (const { id } of calendars.rows) await dropSubscriptions(ctx, id);
      const { rows } = await ctx.db.query<AccountRow & { shared: boolean }>(
        `DELETE FROM accounts a WHERE id = $1 RETURNING a.*, EXISTS (
           SELECT 1 FROM accounts o WHERE o.provider = a.provider AND o.provider_account_id = a.provider_account_id AND o.id <> a.id) AS shared`,
        [params.id],
      );
      const deleted = rows[0];
      if (!deleted) throw notFound('Account');
      // Google revokes every token this app holds for the person, so skip it while another of your users has the same calendar connected.
      if (!deleted.shared && ctx.providers[deleted.provider]) {
        await providerFor(ctx, deleted.provider)
          .revoke(decrypt(ctx.config.ENCRYPTION_KEY, deleted.refresh_token, tokenContext(deleted)))
          .catch((error: unknown) => ctx.log.warn({ account: deleted.id, err: error }, 'could not revoke access'));
      }
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/calendars',
    {
      schema: {
        tags: ['Calendars'],
        summary: "List a user's or an account's calendars",
        querystring: z
          .object({ user_id: z.string().optional(), account_id: z.uuid().optional() })
          .refine((query) => query.user_id !== undefined || query.account_id !== undefined, 'user_id or account_id is required'),
        response: { 200: list(calendar) },
      },
    },
    async ({ query }) => {
      const { rows } = await ctx.db.query<CalendarRow>(
        `SELECT c.* FROM calendars c JOIN accounts a ON a.id = c.account_id
         WHERE ($1::text IS NULL OR a.user_id = $1) AND ($2::uuid IS NULL OR a.id = $2) ORDER BY c.is_primary DESC, c.name, c.id`,
        [query.user_id ?? null, query.account_id ?? null],
      );
      return { data: rows.map(toCalendar) };
    },
  );

  app.patch(
    '/calendars/:id',
    {
      schema: {
        tags: ['Calendars'],
        summary: 'Turn syncing on or off',
        description: 'A calendar that is off has no stored events and is ignored by availability.',
        params: idParam,
        body: z.object({ synced: z.boolean() }),
        response: { 200: calendar },
      },
    },
    async ({ params, body }) => {
      const { rows } = await ctx.db.query<CalendarRow>(
        `UPDATE calendars c SET synced = $2,
           next_sync_at = CASE WHEN o.synced = $2 THEN c.next_sync_at ELSE now() END,
           cursor = CASE WHEN $2 THEN c.cursor END,
           initial_synced_at = CASE WHEN $2 THEN c.initial_synced_at END,
           last_synced_at = CASE WHEN $2 THEN c.last_synced_at END
         FROM (SELECT id, synced FROM calendars WHERE id = $1 FOR UPDATE) o WHERE c.id = o.id RETURNING c.*`,
        [params.id, body.synced],
      );
      if (!rows[0]) throw notFound('Calendar');
      if (!body.synced) {
        await ctx.db.query('DELETE FROM events WHERE calendar_id = $1', [params.id]);
        await dropSubscriptions(ctx, params.id);
      }
      return toCalendar(rows[0]);
    },
  );

  app.post(
    '/calendars/:id/sync',
    { schema: { tags: ['Calendars'], summary: 'Sync a calendar now', params: idParam, response: { 202: calendar } } },
    async ({ params }, reply) => {
      await requestSync(ctx.db, params.id);
      const { rows } = await ctx.db.query<CalendarRow>('SELECT * FROM calendars WHERE id = $1', [params.id]);
      if (!rows[0]) throw notFound('Calendar');
      return reply.code(202).send(toCalendar(rows[0]));
    },
  );
};
