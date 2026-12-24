import { randomBytes } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Context } from '../context.ts';
import { encrypt } from '../crypto.ts';
import { ApiError, notFound } from '../errors.ts';
import { delivery, eventType, idParam, list, webhook } from '../schemas.ts';
import { EVENT_TYPES } from '../webhooks.ts';

type EndpointRow = { id: string; url: string; event_types: string[]; created_at: Date };
type DeliveryRow = {
  id: string;
  endpoint_id: string;
  event_id: string;
  type: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  created_at: Date;
};

const toWebhook = ({ id, url, event_types, created_at }: EndpointRow) => ({ id, url, event_types, created_at: created_at.toISOString() });
const toDelivery = (row: DeliveryRow) => ({
  id: row.id,
  webhook_id: row.endpoint_id,
  event_id: row.event_id,
  type: row.type,
  status: row.status,
  attempts: row.attempts,
  next_attempt_at: row.status === 'pending' ? row.next_attempt_at.toISOString() : null,
  last_error: row.last_error,
  created_at: row.created_at.toISOString(),
});

export const webhookRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.post(
    '/webhooks',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'Add a webhook endpoint',
        description: 'The secret is only shown here. Requests are signed as described at standardwebhooks.com.',
        body: z.object({ url: z.url({ protocol: /^https?$/ }), event_types: z.array(eventType).min(1).default([...EVENT_TYPES]) }),
        response: { 201: webhook.extend({ secret: z.string() }) },
      },
    },
    async ({ body }, reply) => {
      const secret = `whsec_${randomBytes(32).toString('base64')}`;
      const { rows } = await ctx.db.query<EndpointRow>('INSERT INTO webhook_endpoints (url, event_types, secret) VALUES ($1, $2, $3) RETURNING *', [
        body.url,
        body.event_types,
        encrypt(ctx.config.ENCRYPTION_KEY, secret, 'webhook'),
      ]);
      return reply.code(201).send({ ...toWebhook(rows[0]!), secret });
    },
  );

  app.get('/webhooks', { schema: { tags: ['Webhooks'], summary: 'List webhook endpoints', response: { 200: list(webhook) } } }, async () => {
    const { rows } = await ctx.db.query<EndpointRow>('SELECT * FROM webhook_endpoints ORDER BY created_at');
    return { data: rows.map(toWebhook) };
  });

  app.delete(
    '/webhooks/:id',
    { schema: { tags: ['Webhooks'], summary: 'Remove a webhook endpoint', params: idParam, response: { 204: z.null() } } },
    async ({ params }, reply) => {
      const { rowCount } = await ctx.db.query('DELETE FROM webhook_endpoints WHERE id = $1', [params.id]);
      if (!rowCount) throw notFound('Webhook');
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/deliveries',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'List recent webhook deliveries',
        querystring: z.object({
          webhook_id: z.uuid().optional(),
          status: z.enum(['pending', 'delivered', 'failed']).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: list(delivery) },
      },
    },
    async ({ query }) => {
      const { rows } = await ctx.db.query<DeliveryRow>(
        `SELECT d.*, e.type, e.created_at FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id
         WHERE ($1::uuid IS NULL OR d.endpoint_id = $1) AND ($2::text IS NULL OR d.status = $2) ORDER BY e.created_at DESC, e.sequence DESC LIMIT $3`,
        [query.webhook_id ?? null, query.status ?? null, query.limit],
      );
      return { data: rows.map(toDelivery) };
    },
  );

  app.post(
    '/deliveries/:id/retry',
    { schema: { tags: ['Webhooks'], summary: 'Send a failed delivery again', params: idParam, response: { 202: delivery } } },
    async ({ params }, reply) => {
      const { rows } = await ctx.db.query<DeliveryRow>(
        `UPDATE webhook_deliveries d SET status = 'pending', attempts = 0, next_attempt_at = now() FROM webhook_events e
         WHERE d.id = $1 AND e.id = d.event_id AND d.status = 'failed' RETURNING d.*, e.type, e.created_at`,
        [params.id],
      );
      if (!rows[0]) throw new ApiError(404, 'not_found', 'No failed delivery with this ID');
      return reply.code(202).send(toDelivery(rows[0]));
    },
  );
};
