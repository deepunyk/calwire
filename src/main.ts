import { ConfigError, loadConfig, type Config } from './config.ts';
import { createPool, migrate } from './db.ts';
import { buildServer } from './server.ts';
import { startWorker } from './worker.ts';

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}
const db = createPool(config.DATABASE_URL, Math.max(20, config.SYNC_CONCURRENCY + 10));
await migrate(db);
const { app, ctx } = await buildServer(config, db);
await app.listen({ port: config.PORT, host: config.HOST });
if (Object.keys(ctx.providers).length === 0) app.log.warn('no provider credentials are set, so no calendars can be connected');
if (!config.pushEnabled) app.log.info(`push is off, polling every ${config.POLL_INTERVAL_SECONDS}s`);
const worker = config.WORKER === 'on' ? startWorker(ctx) : null;

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    app.log.info('shutting down');
    await app.close();
    await worker?.stop();
    await db.end();
  });
}
