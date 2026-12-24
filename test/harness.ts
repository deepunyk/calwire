import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { Webhook } from 'standardwebhooks';
import { FakeProviders } from '../dev/fake-providers.ts';
import { loadConfig } from '../src/config.ts';
import type { Context } from '../src/context.ts';
import { createPool, migrate, type Db } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { syncNextAccount } from '../src/sync.ts';
import { deliverDue } from '../src/webhooks.ts';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:calwire@127.0.0.1:55439/postgres';
export const API_KEY = 'test-key-that-is-long-enough';

export type Received = { type: string; sequence: number; data: Record<string, any> };
type Answer = { status: number; body: any; headers: Record<string, unknown> };

export type Harness = {
  app: FastifyInstance;
  ctx: Context;
  db: Db;
  fake: FakeProviders;
  api: (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer>;
  connect: (provider: 'google' | 'microsoft', userId?: string) => Promise<string>;
  /** Runs every sync that is due, then delivers every webhook that is due. */
  settle: () => Promise<void>;
  /** Makes everything due and settles. */
  sync: () => Promise<void>;
  /** Webhooks received since the last call. Signatures are checked on arrival. */
  received: () => Received[];
  receiver: { status: number };
  close: () => Promise<void>;
};

/** A real server on its own database, talking to the fake providers over HTTP. The worker is stepped by hand. */
export async function start(env: Record<string, string> = {}): Promise<Harness> {
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const databaseUrl = new URL(ADMIN_URL);
  databaseUrl.pathname = name;
  const db = createPool(databaseUrl.toString());
  await migrate(db);
  const fake = await new FakeProviders().start();

  const config = loadConfig({
    DATABASE_URL: databaseUrl.toString(),
    PUBLIC_URL: 'http://127.0.0.1',
    API_KEYS: API_KEY,
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    PUSH: 'on',
    LOG_LEVEL: 'silent',
    ...fake.env(),
    ...env,
  });
  const { app, ctx } = await buildServer(config, db);
  config.PUBLIC_URL = await app.listen({ port: 0, host: '127.0.0.1' });

  const inbox: Received[] = [];
  const receiver = { status: 200 };
  let secret = '';
  const sink = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const event = new Webhook(secret).verify(body, req.headers as Record<string, string>) as Received;
      if (receiver.status === 200) inbox.push(event);
      res.writeHead(receiver.status).end();
    } catch {
      res.writeHead(401).end();
    }
  });
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));

  const api: Harness['api'] = async (method, url, body, headers = {}) => {
    const response = await app.inject({ method, url, headers: { authorization: `Bearer ${API_KEY}`, ...headers }, ...(body ? { payload: body } : {}) });
    return { status: response.statusCode, body: response.body ? response.json() : null, headers: response.headers };
  };
  const hook = await api('POST', '/v1/webhooks', { url: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/` });
  secret = hook.body.secret;

  const settle = async () => {
    while (await syncNextAccount(ctx));
    while (await deliverDue(ctx));
  };

  return {
    app,
    ctx,
    db,
    fake,
    api,
    settle,
    receiver,
    received: () => inbox.splice(0),
    sync: async () => {
      await db.query('UPDATE calendars SET next_sync_at = now()');
      await settle();
    },
    connect: async (provider, userId = 'user-1') => {
      const link = await api('POST', '/v1/connect-links', { user_id: userId, provider, redirect_url: 'https://app.test/done' });
      const landed = await followConnect(link.body.url);
      const accountId = new URL(landed).searchParams.get('account_id');
      if (!accountId) throw new Error(`Connecting failed: ${landed}`);
      return accountId;
    },
    close: async () => {
      await app.close();
      await fake.stop();
      sink.closeAllConnections();
      sink.close();
      await db.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** Walks the connect flow like a browser would, and returns where the person ends up. */
export async function followConnect(url: string): Promise<string> {
  const first = await fetch(url, { redirect: 'manual' });
  const cookie = first.headers.get('set-cookie')?.split(';')[0] ?? '';
  const second = await fetch(first.headers.get('location')!, { redirect: 'manual' });
  const third = await fetch(second.headers.get('location')!, { redirect: 'manual', headers: { cookie } });
  return third.headers.get('location') ?? `HTTP ${third.status}`;
}

const HOUR = 3600_000;
const base = Math.ceil(Date.now() / (24 * HOUR)) * 24 * HOUR;
/** An instant some hours after the next UTC midnight, so tests never straddle the sync window. */
export const at = (hours: number) => new Date(base + hours * HOUR).toISOString();
export const day = (days: number) => at(days * 24).slice(0, 10);

export const google = (id: string, summary: string, start: number, end: number, extra: Record<string, unknown> = {}) => ({
  id,
  status: 'confirmed',
  summary,
  start: { dateTime: at(start), timeZone: 'Europe/Berlin' },
  end: { dateTime: at(end), timeZone: 'Europe/Berlin' },
  ...extra,
});
const graphTime = (hours: number) => ({ dateTime: at(hours).replace('Z', '0000'), timeZone: 'UTC' });
export const outlook = (id: string, subject: string, start: number, end: number, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'singleInstance',
  subject,
  isAllDay: false,
  showAs: 'busy',
  originalStartTimeZone: 'W. Europe Standard Time',
  start: graphTime(start),
  end: graphTime(end),
  ...extra,
});
