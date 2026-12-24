import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Context } from '../context.ts';
import { safeEqual, sha256 } from '../crypto.ts';
import { idParam } from '../schemas.ts';
import { requestSync } from '../sync.ts';

/** Notifications from Google and Microsoft. They only say that something changed, so each one just makes the calendar due. */
export const providerHooks = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  async function findCalendar(subscriptionId: string, secret: unknown): Promise<string | null> {
    if (typeof secret !== 'string') return null;
    const { rows } = await ctx.db.query<{ calendar_id: string; secret: string }>('SELECT calendar_id, secret FROM subscriptions WHERE id = $1', [subscriptionId]);
    return rows[0] && safeEqual(rows[0].secret, sha256(secret)) ? rows[0].calendar_id : null;
  }

  app.post('/hooks/google/:id', { schema: { hide: true, params: idParam } }, async (request, reply) => {
    const calendarId = await findCalendar(request.params.id, request.headers['x-goog-channel-token']);
    // "sync" only confirms the channel was opened.
    if (calendarId && request.headers['x-goog-resource-state'] !== 'sync') await requestSync(ctx.db, calendarId);
    return reply.code(204).send();
  });

  app.post(
    '/hooks/microsoft/:id',
    {
      schema: {
        hide: true,
        params: idParam,
        querystring: z.object({ validationToken: z.string().optional() }),
        body: z.object({ value: z.array(z.object({ clientState: z.string().nullish(), lifecycleEvent: z.string().optional() })) }).nullish(),
      },
    },
    async (request, reply) => {
      // Graph checks the address by asking for this token back.
      if (request.query.validationToken !== undefined) {
        return reply.type('text/plain').header('x-content-type-options', 'nosniff').send(request.query.validationToken);
      }
      for (const notification of request.body?.value ?? []) {
        const calendarId = await findCalendar(request.params.id, notification.clientState);
        if (!calendarId) continue;
        if (notification.lifecycleEvent === 'subscriptionRemoved' || notification.lifecycleEvent === 'reauthorizationRequired') {
          // Expiring it here makes the next sync open a new one.
          await ctx.db.query('UPDATE subscriptions SET expires_at = now() WHERE id = $1', [request.params.id]);
        }
        await requestSync(ctx.db, calendarId);
      }
      return reply.code(202).send();
    },
  );
};
