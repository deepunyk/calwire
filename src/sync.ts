import { randomUUID } from 'node:crypto';
import type { Context } from './context.ts';
import { randomToken, sha256 } from './crypto.ts';
import { transaction, type Tx } from './db.ts';
import { applyChanges, type CalendarRef } from './events.ts';
import { ProviderError, type Provider, type Window } from './providers/types.ts';
import { withToken } from './tokens.ts';
import { emit } from './webhooks.ts';

const DAY_MS = 24 * 3600_000;
/** Extra days fetched on each side, which sets how often the window has to be moved with a full sync. */
const WINDOW_SLACK_DAYS = 7;
const LEASE = `interval '2 minutes'`;
const CALENDAR_LIST_REFRESH = `interval '6 hours'`;
const PUSH_RENEW_BEFORE = `interval '1 day'`;

type Lease = { accountId: string; token: string };
type CalendarRow = {
  id: string;
  account_id: string;
  provider_calendar_id: string;
  timezone: string;
  cursor: string | null;
  window_start: Date | null;
  window_end: Date | null;
  initial_synced_at: Date | null;
  failures: number;
};

class LeaseLost extends Error {}

export const backoffSeconds = (failures: number) => Math.min(30 * 2 ** Math.min(failures, 10), 3600);

/** Makes a calendar due now. Requests that arrive together collapse into one sync. */
export async function requestSync(db: { query: Tx['query'] }, calendarId: string): Promise<void> {
  await db.query('UPDATE calendars SET next_sync_at = least(next_sync_at, now()) WHERE id = $1', [calendarId]);
}

/**
 * Claims one account that has work due and does all of it. Returns false when nothing is due.
 * The claim covers the whole account because both providers limit requests per user.
 */
export async function syncNextAccount(ctx: Context): Promise<boolean> {
  const { rows } = await ctx.db.query<{ id: string; lease_token: string }>(
    `UPDATE accounts SET lease_token = gen_random_uuid(), lease_until = now() + ${LEASE}
     WHERE id = (
       SELECT a.id FROM accounts a
       WHERE a.status = 'active' AND a.lease_until <= now() AND a.blocked_until <= now() AND a.provider = ANY ($1)
         AND (a.calendars_refresh_at <= now()
           OR EXISTS (SELECT 1 FROM calendars c WHERE c.account_id = a.id AND c.synced AND c.next_sync_at <= now()))
       ORDER BY a.lease_until LIMIT 1 FOR UPDATE SKIP LOCKED
     ) RETURNING id, lease_token`,
    [Object.keys(ctx.providers)],
  );
  const claimed = rows[0];
  if (!claimed) return false;
  const lease = { accountId: claimed.id, token: claimed.lease_token };
  try {
    await syncAccount(ctx, lease);
  } catch (error) {
    if (!(error instanceof LeaseLost)) throw error;
    ctx.log.warn({ account: lease.accountId }, 'another worker took over this account');
  } finally {
    await ctx.db.query('UPDATE accounts SET lease_token = NULL, lease_until = now() WHERE id = $1 AND lease_token = $2', [lease.accountId, lease.token]);
  }
  return true;
}

async function syncAccount(ctx: Context, lease: Lease): Promise<void> {
  const { rows } = await ctx.db.query<{ due: boolean }>('SELECT calendars_refresh_at <= now() AS due FROM accounts WHERE id = $1', [lease.accountId]);
  if (rows[0]?.due) {
    try {
      await refreshCalendars(ctx, lease.accountId);
    } catch (error) {
      if (await stopsAccount(ctx, lease, error)) return;
      const message = describe(ctx, error, { account: lease.accountId }, 'could not list calendars');
      await ctx.db.query(
        `UPDATE accounts SET failures = failures + 1, last_error = $2,
           calendars_refresh_at = now() + make_interval(secs => least(30 * 2 ^ least(failures, 10), 3600)) WHERE id = $1`,
        [lease.accountId, message],
      );
    }
  }

  for (;;) {
    await renewLease(ctx, lease);
    // Rescheduling before the sync means a notification that arrives during it still triggers another one.
    const { rows: due } = await ctx.db.query<CalendarRow>(
      `UPDATE calendars SET next_sync_at = now() + make_interval(secs => $2)
       WHERE id = (SELECT id FROM calendars WHERE account_id = $1 AND synced AND next_sync_at <= now() ORDER BY next_sync_at LIMIT 1)
       RETURNING *`,
      [lease.accountId, ctx.config.POLL_INTERVAL_SECONDS * (0.9 + Math.random() * 0.2)],
    );
    const calendar = due[0];
    if (!calendar) return;
    try {
      await syncCalendar(ctx, lease, calendar);
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      const message = describe(ctx, error, { calendar: calendar.id }, 'calendar sync failed');
      await ctx.db.query(
        `UPDATE calendars SET failures = failures + 1, last_error = $2, next_sync_at = now() + make_interval(secs => $3) WHERE id = $1`,
        [calendar.id, message, backoffSeconds(calendar.failures)],
      );
      if (error instanceof ProviderError && error.kind === 'not_found') {
        // Probably deleted. Refreshing the list removes it.
        await ctx.db.query('UPDATE accounts SET calendars_refresh_at = now() WHERE id = $1', [lease.accountId]);
      }
      if (await stopsAccount(ctx, lease, error)) return;
    }
  }
}

/** Some failures affect every calendar of the account, so trying the next one would only make things worse. */
async function stopsAccount(ctx: Context, lease: Lease, error: unknown): Promise<boolean> {
  if (!(error instanceof ProviderError)) return false;
  if (error.kind === 'grant_revoked') return true;
  if (error.kind !== 'rate_limited' && error.kind !== 'auth') return false;
  const seconds = Math.max(error.retryAfterMs ?? 0, 60_000) / 1000;
  await ctx.db.query('UPDATE accounts SET blocked_until = now() + make_interval(secs => $2) WHERE id = $1', [lease.accountId, seconds]);
  return true;
}

async function renewLease(ctx: Context, lease: Lease): Promise<void> {
  const { rowCount } = await ctx.db.query(`UPDATE accounts SET lease_until = now() + ${LEASE} WHERE id = $1 AND lease_token = $2`, [lease.accountId, lease.token]);
  if (!rowCount) throw new LeaseLost();
}

async function refreshCalendars(ctx: Context, accountId: string): Promise<void> {
  const calendars = await withToken(ctx, accountId, (token, provider) => provider.listCalendars(token));
  await transaction(ctx.db, async (tx) => {
    for (const calendar of calendars) {
      // Read-only calendars are usually holidays and other people's, so they start switched off.
      await tx.query(
        `INSERT INTO calendars (account_id, provider_calendar_id, name, timezone, is_primary, can_write, synced)
         SELECT $1, $2, $3, $4, $5, $6, $5 OR $6 WHERE EXISTS (SELECT 1 FROM accounts WHERE id = $1)
         ON CONFLICT (account_id, provider_calendar_id) DO UPDATE SET
           name = excluded.name, is_primary = excluded.is_primary, can_write = excluded.can_write, timezone = excluded.timezone,
           -- All-day events are stored as instants in the calendar's zone, so a new zone needs a full sync.
           cursor = CASE WHEN calendars.timezone = excluded.timezone THEN calendars.cursor END,
           next_sync_at = CASE WHEN calendars.timezone = excluded.timezone THEN calendars.next_sync_at ELSE now() END`,
        [accountId, calendar.id, calendar.name, calendar.timezone, calendar.primary, calendar.canWrite],
      );
    }
    const { rows: gone } = await tx.query<{ id: string; user_id: string }>(
      `DELETE FROM calendars c USING accounts a WHERE a.id = c.account_id AND c.account_id = $1 AND NOT c.provider_calendar_id = ANY ($2)
       RETURNING c.id, a.user_id`,
      [accountId, calendars.map((calendar) => calendar.id)],
    );
    await emit(tx, gone.map((row) => ({ type: 'calendar.deleted' as const, data: { account_id: accountId, user_id: row.user_id, calendar_id: row.id } })));
    await tx.query(`UPDATE accounts SET calendars_refresh_at = now() + ${CALENDAR_LIST_REFRESH}, failures = 0, last_error = NULL WHERE id = $1`, [accountId]);
  });
}

async function syncCalendar(ctx: Context, lease: Lease, calendar: CalendarRow): Promise<void> {
  const { SYNC_PAST_DAYS, SYNC_FUTURE_DAYS } = ctx.config;
  const { rows } = await ctx.db.query<{ now: Date }>('SELECT now()');
  const startedAt = rows[0]!.now;
  const onPage = () => renewLease(ctx, lease);
  const fetchChanges = (cursor: string | null, window: Window) =>
    withToken(ctx, calendar.account_id, (token, provider) =>
      provider.syncEvents(token, { calendarId: calendar.provider_calendar_id, cursor, window, onPage }),
    );

  // Providers tie a cursor to the window it was created with, so moving the window takes a full sync.
  const covered = calendar.window_end && calendar.window_end.getTime() >= startedAt.getTime() + SYNC_FUTURE_DAYS * DAY_MS;
  let cursor = covered ? calendar.cursor : null;
  let window: Window = { start: calendar.window_start!, end: calendar.window_end! };
  const freshWindow = (): Window => ({
    start: new Date(startedAt.getTime() - (SYNC_PAST_DAYS + WINDOW_SLACK_DAYS) * DAY_MS),
    end: new Date(startedAt.getTime() + (SYNC_FUTURE_DAYS + WINDOW_SLACK_DAYS) * DAY_MS),
  });
  if (!cursor) window = freshWindow();

  let result: Awaited<ReturnType<Provider['syncEvents']>>;
  try {
    result = await fetchChanges(cursor, window);
  } catch (error) {
    if (!cursor || !(error instanceof ProviderError) || error.kind !== 'cursor_expired') throw error;
    ctx.log.info({ calendar: calendar.id }, 'sync cursor expired, starting over');
    cursor = null;
    window = freshWindow();
    result = await fetchChanges(null, window);
  }

  const full = cursor === null;
  // Events, webhooks and the new cursor commit together. If this fails, the next run sees the same changes again.
  await transaction(ctx.db, async (tx) => {
    const locked = await tx.query<CalendarRef & { initial_synced_at: Date | null }>(
      `SELECT c.id, c.account_id, c.timezone, c.initial_synced_at, a.user_id, a.email
       FROM calendars c JOIN accounts a ON a.id = c.account_id
       WHERE c.id = $1 AND c.synced AND a.lease_token = $2 FOR UPDATE OF c`,
      [calendar.id, lease.token],
    );
    const current = locked.rows[0];
    if (!current) return; // switched off, disconnected or taken over while we were fetching
    const first = current.initial_synced_at === null;
    const { incomplete } = await applyChanges(tx, current, result.changes, { window, silent: first, ...(full && { snapshotStartedAt: startedAt }) });
    const startOver = incomplete && !full;
    if (startOver) ctx.log.info({ calendar: calendar.id }, 'a change refers to an unknown event, starting over');
    await tx.query(
      `UPDATE calendars SET cursor = $2, window_start = $3, window_end = $4, last_synced_at = $5, initial_synced_at = coalesce(initial_synced_at, now()),
         failures = 0, last_error = NULL, next_sync_at = CASE WHEN $6 THEN now() ELSE next_sync_at END WHERE id = $1`,
      [calendar.id, startOver ? null : result.cursor, window.start, window.end, startedAt, startOver],
    );
    if (first) {
      await emit(tx, [{ type: 'calendar.synced', data: { account_id: current.account_id, user_id: current.user_id, calendar_id: current.id } }]);
    }
  });
  await ensurePush(ctx, calendar);
}

/** Keeps a push subscription alive. Push only speeds things up: polling continues either way, so a failure here is not a sync failure. */
async function ensurePush(ctx: Context, calendar: CalendarRow): Promise<void> {
  if (!ctx.config.pushEnabled) return;
  const { rows } = await ctx.db.query<{ fresh: boolean; waiting: boolean }>(
    `SELECT push_retry_at > now() AS waiting,
       EXISTS (SELECT 1 FROM subscriptions WHERE calendar_id = c.id AND expires_at > now() + ${PUSH_RENEW_BEFORE}) AS fresh
     FROM calendars c WHERE id = $1 AND synced`,
    [calendar.id],
  );
  if (!rows[0] || rows[0].fresh || rows[0].waiting) return;

  const id = randomUUID();
  const secret = randomToken();
  try {
    const result = await withToken(ctx, calendar.account_id, async (token, provider) => {
      // Saved first, because the provider may call us before it answers.
      await ctx.db.query('INSERT INTO subscriptions (id, calendar_id, secret) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, calendar.id, sha256(secret)]);
      return provider.subscribe(token, calendar.provider_calendar_id, { id, secret, address: `${ctx.config.PUBLIC_URL}/hooks/${provider.name}/${id}` });
    });
    if (!result) {
      await ctx.db.query('DELETE FROM subscriptions WHERE id = $1', [id]);
      await ctx.db.query(`UPDATE calendars SET push_retry_at = now() + interval '1 day' WHERE id = $1`, [calendar.id]);
      return;
    }
    await ctx.db.query('UPDATE subscriptions SET provider_subscription_id = $2, provider_resource_id = $3, expires_at = $4 WHERE id = $1', [
      id,
      result.subscriptionId,
      result.resourceId,
      result.expiresAt,
    ]);
    const replaced = await dropSubscriptions(ctx, calendar.id, id);
    // Catch anything that changed between the sync above and the first subscription.
    if (replaced === 0) await requestSync(ctx.db, calendar.id);
  } catch (error) {
    describe(ctx, error, { calendar: calendar.id }, 'could not subscribe to changes, polling instead');
    await ctx.db.query('DELETE FROM subscriptions WHERE id = $1', [id]);
    await ctx.db.query(`UPDATE calendars SET push_retry_at = now() + interval '1 hour' WHERE id = $1`, [calendar.id]);
  }
}

/** Forgets a calendar's subscriptions and tells the provider to stop, where possible. */
export async function dropSubscriptions(ctx: Context, calendarId: string, keep: string | null = null): Promise<number> {
  const { rows } = await ctx.db.query<{ provider_subscription_id: string | null; provider_resource_id: string | null; account_id: string }>(
    `DELETE FROM subscriptions s USING calendars c WHERE c.id = s.calendar_id AND s.calendar_id = $1 AND s.id IS DISTINCT FROM $2 RETURNING s.*, c.account_id`,
    [calendarId, keep],
  );
  for (const row of rows) {
    if (!row.provider_subscription_id) continue;
    const subscription = { subscriptionId: row.provider_subscription_id, resourceId: row.provider_resource_id };
    await withToken(ctx, row.account_id, (token, provider) => provider.unsubscribe(token, subscription)).catch((error: unknown) => {
      ctx.log.debug({ calendar: calendarId, err: error }, 'could not stop a subscription, it will expire');
    });
  }
  return rows.length;
}

/** Logs an error and returns text that is safe to store and show through the API. */
function describe(ctx: Context, error: unknown, fields: object, message: string): string {
  if (error instanceof ProviderError) {
    ctx.log.warn({ ...fields, kind: error.kind, error: error.message }, message);
    return error.message;
  }
  ctx.log.error({ ...fields, err: error }, message);
  return 'Internal error, see the server logs';
}
