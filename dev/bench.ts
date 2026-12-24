import { at, google, start } from '../test/harness.ts';

/** Times the expensive paths on one very large calendar. Needs the same database as the tests. */
const EVENTS = 10_000;
const h = await start();
h.fake.pageSize = 1000;
const { calendar } = h.fake.addPerson('google', 'ada@example.com');
for (let i = 0; i < EVENTS; i++) {
  const hour = (i * 8000) / EVENTS;
  h.fake.put(calendar, google(`e${i}`, `Event ${i}`, hour, hour + 0.5));
}
await h.connect('google');

const time = async (name: string, run: () => Promise<unknown>) => {
  const started = performance.now();
  await run();
  console.log(`${String(Math.round(performance.now() - started)).padStart(6)} ms  ${name}`);
};
const range = { start: at(0), end: at(30 * 24) };
await time(`first sync, ${EVENTS} events`, h.settle);
await time('incremental sync, no changes', h.sync);
h.fake.expireCursors(calendar);
await time('full resync, no changes', h.sync);
for (const run of [1, 2]) {
  await time(`availability over 30 days, run ${run}`, () => h.api('POST', '/v1/availability', { ...range, participants: [{ user_id: 'user-1' }], duration_minutes: 30 }));
}
await h.close();
