import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler, type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from './config.ts';
import { createProviders, type Context } from './context.ts';
import { safeEqual } from './crypto.ts';
import type { Db } from './db.ts';
import { ApiError, PROVIDER_ERRORS } from './errors.ts';
import { ProviderError } from './providers/types.ts';
import { accountRoutes } from './routes/accounts.ts';
import { availabilityRoutes } from './routes/availability.ts';
import { connectApi, connectPages } from './routes/connect.ts';
import { eventRoutes } from './routes/events.ts';
import { providerHooks } from './routes/hooks.ts';
import { homePage, statusRoutes } from './routes/status.ts';
import { webhookRoutes } from './routes/webhooks.ts';

export async function buildServer(config: Config, db: Db): Promise<{ app: FastifyInstance; ctx: Context }> {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // URLs carry connect tokens and OAuth codes, so only the route is logged.
      serializers: { req: (request) => ({ method: request.method, route: request.routeOptions?.url ?? 'unknown' }) },
    },
    trustProxy: true,
  });
  const ctx: Context = { config, db, log: app.log as FastifyBaseLogger, providers: createProviders(config) };
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) => reply.code(status).send({ error: { code, message, details } });
    if (hasZodFastifySchemaValidationErrors(error)) {
      const problems = error.validation.map(({ instancePath, message }) => ({ path: instancePath, message }));
      return send(400, 'invalid_request', `Invalid ${error.validationContext ?? 'request'}`, problems);
    }
    if (error instanceof ApiError) return send(error.status, error.code, error.message, error.details);
    if (error instanceof ProviderError) {
      if (error.retryAfterMs) reply.header('retry-after', Math.ceil(error.retryAfterMs / 1000));
      const { status, code } = PROVIDER_ERRORS[error.kind];
      return send(status, code, error.message);
    }
    if (error.statusCode && error.statusCode < 500) return send(error.statusCode, 'invalid_request', error.message);
    request.log.error({ err: error }, 'request failed');
    return send(500, 'internal_error', 'Something went wrong');
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'No such route' } }));

  await app.register(cookie);
  await app.register(swagger, {
    openapi: {
      info: { title: 'Calwire', version: '0.1.0', description: 'Google and Outlook calendars behind one API.' },
      servers: [{ url: config.PUBLIC_URL }],
      components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } } },
      security: [{ apiKey: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/healthz', { schema: { hide: true } }, async () => {
    await db.query('SELECT 1');
    return { status: 'ok' };
  });
  await app.register(homePage(ctx));
  await app.register(connectPages(ctx));
  await app.register(providerHooks(ctx));

  const api: FastifyPluginAsyncZod = async (v1) => {
    v1.addHook('onRequest', async (request) => {
      const key = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
      if (!key || !config.API_KEYS.some((known) => safeEqual(known, key))) {
        throw new ApiError(401, 'unauthorized', 'Send your API key as "Authorization: Bearer <key>"');
      }
    });
    for (const routes of [statusRoutes, connectApi, accountRoutes, eventRoutes, availabilityRoutes, webhookRoutes]) await v1.register(routes(ctx));
  };
  await app.register(api, { prefix: '/v1' });
  return { app, ctx };
}

