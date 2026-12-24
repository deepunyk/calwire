import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { loadConfig } from '../src/config.ts';
import { createPool, migrate } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { startWorker } from '../src/worker.ts';
import { FakeProviders } from './fake-providers.ts';

/** Runs Calwire against fake Google and Outlook accounts, so it can be tried without any credentials. */

const API_KEY = 'demo-key-only-for-local-use';
const PORT = 3000;
const hour = 3600_000;
const tomorrow = Math.ceil(Date.now() / (24 * hour)) * 24 * hour;
const at = (hours: number) => new Date(tomorrow + hours * hour).toISOString();

const fake = await new FakeProviders().start(4010, process.env.DEMO_HOST ?? '127.0.0.1');
fake.url = 'http://127.0.0.1:4010';
const ada = fake.addPerson('google', 'ada@example.com', 'Europe/London');
const bob = fake.addPerson('microsoft', 'bob@example.com');
const meeting = (id: string, summary: string, start: number, end: number) =>
  fake.put(ada.calendar, { id, status: 'confirmed', summary, start: { dateTime: at(start) }, end: { dateTime: at(end) } });
meeting('standup', 'Standup', 9, 9.5);
meeting('review', 'Design review', 11, 12);
fake.put(bob.calendar, {
  id: 'planning',
  type: 'singleInstance',
  subject: 'Planning',
  isAllDay: false,
  showAs: 'busy',
  start: { dateTime: at(10).slice(0, 23), timeZone: 'UTC' },
  end: { dateTime: at(11).slice(0, 23), timeZone: 'UTC' },
});

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set DATABASE_URL to an empty Postgres database');
const config = loadConfig({
  DATABASE_URL: databaseUrl,
  PUBLIC_URL: `http://127.0.0.1:${PORT}`,
  API_KEYS: API_KEY,
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  PUSH: 'on',
  LOG_LEVEL: 'warn',
  ...fake.env(),
});
const db = createPool(config.DATABASE_URL);
await db.query('DROP SCHEMA IF EXISTS calwire_demo CASCADE');
await db.query('CREATE SCHEMA calwire_demo');
await db.end();
const demoUrl = new URL(config.DATABASE_URL);
demoUrl.searchParams.set('options', '-c search_path=calwire_demo');
const demoDb = createPool(demoUrl.toString());
await migrate(demoDb);

const { app, ctx } = await buildServer(config, demoDb);
await app.listen({ port: PORT, host: process.env.DEMO_HOST ?? '127.0.0.1' });
startWorker(ctx);

createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { type, data } = JSON.parse(body);
  console.log(`webhook  ${type}  ${data.event?.title ?? data.user_id ?? ''}`);
  res.end();
}).listen(4011, '127.0.0.1');

const api = async (path: string, body: unknown) => {
  const response = await fetch(`${config.PUBLIC_URL}/v1${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await response.json()) as Record<string, string>;
};
await api('/webhooks', { url: 'http://127.0.0.1:4011/' });
for (const [user_id, provider] of [['ada', 'google'], ['bob', 'microsoft']]) {
  const { url } = await api('/connect-links', { user_id, provider, redirect_url: 'http://127.0.0.1:3000/healthz' });
  const first = await fetch(url!, { redirect: 'manual' });
  const second = await fetch(first.headers.get('location')!, { redirect: 'manual' });
  await fetch(second.headers.get('location')!, { redirect: 'manual', headers: { cookie: first.headers.get('set-cookie')!.split(';')[0]! } });
}

console.log(`
Calwire demo. Everything is fake and is reset on restart.

  API docs   ${config.PUBLIC_URL}/docs
  API key    ${API_KEY}
  Users      ada (Google) and bob (Outlook), both connected

When are both free tomorrow?

  curl -s ${config.PUBLIC_URL}/v1/availability \\
    -H 'Authorization: Bearer ${API_KEY}' -H 'Content-Type: application/json' \\
    -d '{"participants":[{"user_id":"ada"},{"user_id":"bob"}],"start":"${at(9)}","end":"${at(13)}","duration_minutes":30}'

Webhooks are printed below as they arrive.
`);
