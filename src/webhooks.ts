import type { Context } from './context.ts';
import { decrypt, signWebhook } from './crypto.ts';
import type { Db, Tx } from './db.ts';

export const EVENT_TYPES = [
  'account.connected',
  'account.needs_reconnect',
  'calendar.synced',
  'calendar.deleted',
  'event.created',
  'event.updated',
  'event.deleted',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type OutgoingEvent = { type: EventType; data: Record<string, unknown> };

/** Seconds to wait after each failed attempt: about 28 hours in total. */
const RETRY_SECONDS = [5, 60, 300, 1800, 7200, 18000, 28800, 43200];
const TIMEOUT_MS = 10_000;
const BATCH = 20;
const RETENTION_DAYS = 30;

/** Queues webhooks in the caller's transaction, so a change and its notification are saved together or not at all. */
export async function emit(tx: Tx, events: OutgoingEvent[]): Promise<void> {
  if (events.length === 0) return;
  await tx.query(
    `WITH incoming AS (
       SELECT gen_random_uuid() AS id, e.type, e.data, e.position
       FROM jsonb_to_recordset($1::jsonb) AS e(type text, data jsonb, position int)
     ), saved AS (
       INSERT INTO webhook_events (id, type, data)
       SELECT id, type, data FROM incoming i
       WHERE EXISTS (SELECT 1 FROM webhook_endpoints w WHERE i.type = ANY (w.event_types))
       ORDER BY position
       RETURNING id, type
     )
     INSERT INTO webhook_deliveries (endpoint_id, event_id)
     SELECT w.id, saved.id FROM saved JOIN webhook_endpoints w ON saved.type = ANY (w.event_types)`,
    [JSON.stringify(events.map((event, position) => ({ ...event, position })))],
  );
}

type Delivery = {
  id: string;
  attempts: number;
  endpoint_id: string;
  url: string;
  secret: string;
  event_id: string;
  sequence: number;
  type: string;
  data: unknown;
  created_at: Date;
};

/** Sends one batch of due deliveries and returns how many it picked up. */
export async function deliverDue(ctx: Context): Promise<number> {
  // Claiming pushes the next attempt out, so a crash mid-send leads to a retry, not a loss.
  const { rows } = await ctx.db.query<Delivery>(
    `WITH claimed AS (
       UPDATE webhook_deliveries SET attempts = attempts + 1, next_attempt_at = now() + interval '1 minute'
       WHERE id IN (
         SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
       )
       RETURNING *
     )
     SELECT c.id, c.attempts, c.endpoint_id, w.url, w.secret, e.id AS event_id, e.sequence, e.type, e.data, e.created_at
     FROM claimed c JOIN webhook_endpoints w ON w.id = c.endpoint_id JOIN webhook_events e ON e.id = c.event_id
     ORDER BY e.sequence`,
  );
  await Promise.all(rows.map((delivery) => deliver(ctx, delivery)));
  return rows.length;
}

async function deliver(ctx: Context, delivery: Delivery): Promise<void> {
  const error = await send(ctx, delivery);
  if (error === null) {
    await ctx.db.query(`UPDATE webhook_deliveries SET status = 'delivered', delivered_at = now(), last_error = NULL WHERE id = $1`, [delivery.id]);
    return;
  }
  const delay = RETRY_SECONDS[delivery.attempts - 1];
  await ctx.db.query(
    `UPDATE webhook_deliveries SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`,
    [delivery.id, delay === undefined ? 'failed' : 'pending', error, (delay ?? 0) * (0.9 + Math.random() * 0.2)],
  );
  ctx.log.warn({ delivery: delivery.id, attempt: delivery.attempts, error }, 'webhook delivery failed');
}

async function send(ctx: Context, delivery: Delivery): Promise<string | null> {
  const body = JSON.stringify({
    type: delivery.type,
    timestamp: delivery.created_at.toISOString(),
    sequence: delivery.sequence,
    data: delivery.data,
  });
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const secret = decrypt(ctx.config.ENCRYPTION_KEY, delivery.secret, 'webhook');
    const response = await fetch(delivery.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Calwire',
        'webhook-id': delivery.event_id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signWebhook(secret, delivery.event_id, timestamp, body),
      },
      body,
    });
    await response.body?.cancel();
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    return (error as Error).message.slice(0, 300);
  }
}

export async function cleanUp(db: Db): Promise<void> {
  await db.query(`DELETE FROM webhook_events WHERE created_at < now() - make_interval(days => $1)`, [RETENTION_DAYS]);
  await db.query(`DELETE FROM connect_sessions WHERE expires_at < now() - interval '1 day'`);
}
