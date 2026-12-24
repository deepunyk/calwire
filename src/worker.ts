import type { Context } from './context.ts';
import { syncNextAccount } from './sync.ts';
import { cleanUp, deliverDue } from './webhooks.ts';

const IDLE_MS = 1000;
const CLEAN_UP_MS = 3600_000;

/** Runs syncs and webhook deliveries until stopped. Any number of processes can run this against one database. */
export function startWorker(ctx: Context): { stop: () => Promise<void> } {
  const stopping = new AbortController();
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stopping.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      stopping.signal.addEventListener('abort', done);
      if (stopping.signal.aborted) done();
    });

  const loop = async (name: string, idleMs: number, work: () => Promise<boolean>) => {
    while (!stopping.signal.aborted) {
      const busy = await work().catch((error: unknown) => {
        ctx.log.error({ err: error }, `${name} failed`);
        return false;
      });
      if (!busy) await pause(idleMs);
    }
  };

  const loops = [
    ...Array.from({ length: ctx.config.SYNC_CONCURRENCY }, () => loop('sync', IDLE_MS, () => syncNextAccount(ctx))),
    loop('webhooks', IDLE_MS, async () => (await deliverDue(ctx)) > 0),
    loop('clean-up', CLEAN_UP_MS, async () => {
      await cleanUp(ctx.db);
      return false;
    }),
  ];
  return {
    stop: async () => {
      stopping.abort();
      await Promise.all(loops);
    },
  };
}
