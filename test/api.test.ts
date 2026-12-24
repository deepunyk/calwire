import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deliverDue } from '../src/webhooks.ts';
import { at, day, followConnect, google, start, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => void (h = await start()));
afterEach(() => h.close());

const calendarOf = async (user = 'user-1') => (await h.api('GET', `/v1/calendars?user_id=${user}`)).body.data[0];
const setUp = async (provider: 'google' | 'microsoft' = 'google', user = 'user-1') => {
  const added = h.fake.addPerson(provider, `${user}@example.com`);
  const accountId = await h.connect(provider, user);
  await h.settle();
  h.received();
  return { ...added, accountId, id: (await calendarOf(user)).id as string };
};

describe('connecting', () => {
  const link = async () => (await h.api('POST', '/v1/connect-links', { user_id: 'u', provider: 'google', redirect_url: 'https://app.test/done?tab=1' })).body.url;

  it('sends the person back with the account', async () => {
    h.fake.addPerson('google', 'ada@example.com');
    const url = await link();
    const landed = new URL(await followConnect(url));
    expect(landed.origin + landed.pathname).toBe('https://app.test/done');
    expect(Object.fromEntries(landed.searchParams)).toMatchObject({ tab: '1', status: 'connected' });
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(410); // links work once
  });

  it('refuses to finish in a different browser', async () => {
    h.fake.addPerson('google', 'ada@example.com');
    const first = await fetch(await link(), { redirect: 'manual' });
    const second = await fetch(first.headers.get('location')!, { redirect: 'manual' });
    expect((await fetch(second.headers.get('location')!, { redirect: 'manual' })).status).toBe(400);
    expect((await h.db.query('SELECT 1 FROM accounts')).rowCount).toBe(0);
  });

  it('explains when calendar permission was unticked', async () => {
    h.fake.addPerson('google', 'ada@example.com');
    h.fake.grantedGoogleScope = 'openid email';
    expect(new URL(await followConnect(await link())).searchParams.get('error')).toBe('missing_permissions');
  });

  it('only revokes access once the last account using it is gone', async () => {
    const { person, accountId } = await setUp();
    const second = await h.connect('google', 'user-2');
    expect((await h.api('DELETE', `/v1/accounts/${accountId}`)).status).toBe(204);
    expect(person.revoked).toBe(false);
    expect((await h.api('DELETE', `/v1/accounts/${second}`)).status).toBe(204);
    expect(person.revoked).toBe(true);
    expect(h.fake.channels.size).toBe(0);
    expect((await h.db.query('SELECT 1 FROM events')).rowCount).toBe(0);
  });
});

describe('events', () => {
  it.each(['google', 'microsoft'] as const)('creates, updates and deletes in %s', async (provider) => {
    const { calendar, id } = await setUp(provider);
    const created = await h.api('POST', '/v1/events', {
      calendar_id: id,
      title: 'Interview',
      start: at(10),
      end: at(11),
      timezone: 'America/New_York',
      attendees: [{ email: 'cat@example.com' }],
    });
    expect(created).toMatchObject({ status: 201, body: { title: 'Interview', start: at(10), end: at(11), busy: true, attendees: [{ email: 'cat@example.com', response: 'pending' }] } });
    expect(calendar.events.size).toBe(1);

    const url = `/v1/events/${created.body.id}`;
    expect((await h.api('PATCH', url, { title: 'Final interview' })).body).toMatchObject({ title: 'Final interview', start: at(10) });
    expect((await h.api('PATCH', url, { start: day(2), end: day(3), all_day: true })).body).toMatchObject({ all_day: true, start: day(2), end: day(3) });
    expect((await h.api('PATCH', url, { start: at(12), end: at(13), busy: false })).body).toMatchObject({ all_day: false, start: at(12), busy: false });
    expect((await h.api('GET', url)).body.title).toBe('Final interview');
    expect((await h.api('DELETE', url)).status).toBe(204);
    expect((await h.api('GET', url)).status).toBe(404);

    // The sync that follows sees the same changes and must not announce them twice.
    await h.settle();
    expect(h.received().map((event) => event.type)).toEqual(['event.created', 'event.updated', 'event.updated', 'event.updated', 'event.deleted']);
  });

  it.each(['google', 'microsoft'] as const)('books once when a create is retried in %s', async (provider) => {
    const { calendar, id } = await setUp(provider);
    const create = () => h.api('POST', '/v1/events', { calendar_id: id, title: 'Once', start: at(1), end: at(2) }, { 'idempotency-key': 'booking-1' });
    const [first, second] = [await create(), await create()];
    expect(second.body.id).toBe(first.body.id);
    expect(calendar.events.size).toBe(1);
  });

  it('does not let an older snapshot undo or remove a fresh write', async () => {
    const { calendar, id } = await setUp();
    h.fake.put(calendar, google('e', 'Original', 10, 11));
    await h.sync();
    const [event] = (await h.api('GET', `/v1/events?calendar_id=${id}&start=${at(0)}&end=${at(24)}`)).body.data;
    h.received();

    // A full sync has read its snapshot, and the API writes before it is saved.
    h.fake.expireCursors(calendar);
    const snapshot = { items: [structuredClone(calendar.events.get('e'))], nextSyncToken: String(calendar.log.length) };
    h.fake.intercept = async (call) => {
      if (!call.startsWith('GET') || !call.endsWith('/events')) return undefined;
      h.fake.intercept = null;
      await h.db.query('UPDATE calendars SET cursor = NULL');
      await h.api('PATCH', `/v1/events/${event.id}`, { title: 'Edited' });
      await h.api('POST', '/v1/events', { calendar_id: id, title: 'Added', start: at(5), end: at(6) });
      return { status: 200, body: snapshot };
    };
    await h.db.query('UPDATE calendars SET cursor = NULL');
    await h.sync();
    const { data } = (await h.api('GET', `/v1/events?calendar_id=${id}&start=${at(0)}&end=${at(24)}`)).body;
    expect(data.map((e: any) => e.title)).toEqual(['Added', 'Edited']);
    expect(h.received().map((e) => e.type)).toEqual(['event.updated', 'event.created']);
  });

  it('pages through events without gaps, even when they start together', async () => {
    const { calendar, id } = await setUp();
    for (let i = 0; i < 7; i++) h.fake.put(calendar, google(`e${i}`, `E${i}`, 10, 11));
    await h.sync();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { body }: any = await h.api('GET', `/v1/events?calendar_id=${id}&start=${at(0)}&end=${at(24)}&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...body.data.map((event: any) => event.title));
      cursor = body.next_cursor;
    } while (cursor);
    expect(seen.sort()).toEqual(['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6']);
  });

  it('rejects bad input before calling the provider', async () => {
    const { id } = await setUp();
    h.fake.calls.length = 0;
    const base = { calendar_id: id, title: 'x', start: at(1), end: at(2) };
    for (const change of [{ end: at(0) }, { start: day(1) }, { all_day: true }, { timezone: 'Mars/Base' }, { colour: 'red' }, { end: undefined }]) {
      expect((await h.api('POST', '/v1/events', { ...base, ...change })).status).toBe(400);
    }
    expect(h.fake.calls).toEqual([]);
  });

  it('refuses to write to a read-only calendar', async () => {
    const { person } = h.fake.addPerson('google', 'ada@example.com');
    person.calendars.get('ada@example.com')!.canWrite = false;
    await h.connect('google');
    await h.settle();
    const { body, status } = await h.api('POST', '/v1/events', { calendar_id: (await calendarOf()).id, title: 'x', start: at(1), end: at(2) });
    expect([status, body.error.code]).toEqual([403, 'read_only_calendar']);
  });
});

describe('availability', () => {
  const ask = (participants: unknown[], extra = {}) =>
    h.api('POST', '/v1/availability', { participants, start: at(9), end: at(13), duration_minutes: 60, interval_minutes: 60, ...extra });

  it('finds time across Google and Outlook users', async () => {
    const ada = await setUp('google', 'ada');
    const bob = await setUp('microsoft', 'bob');
    const book = (id: string, start: number, extra = {}) => h.api('POST', '/v1/events', { calendar_id: id, title: 'Busy', start: at(start), end: at(start + 1), ...extra });
    await book(ada.id, 9);
    await book(bob.id, 11);
    await book(bob.id, 12, { busy: false });
    const { body, status } = await ask([{ user_id: 'ada' }, { user_id: 'bob' }]);
    expect(status).toBe(200);
    expect(body.data).toEqual([{ start: at(10), end: at(11) }, { start: at(12), end: at(13) }]);
    expect(Date.parse(body.data_as_of)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('ignores declined invitations', async () => {
    const { calendar } = await setUp();
    h.fake.put(calendar, google('no', 'Declined', 9, 13, { attendees: [{ email: 'user-1@example.com', self: true, responseStatus: 'declined' }] }));
    await h.sync();
    expect((await ask([{ user_id: 'user-1' }])).body.data).toHaveLength(4);
  });

  it('never presents an unknown calendar as free', async () => {
    const reason = async (user: string) => {
      const { status, body } = await ask([{ user_id: user }]);
      expect(status).toBe(409);
      return body.error.details[0].reason;
    };
    expect(await reason('nobody')).toBe('not_connected');

    h.fake.addPerson('google', 'new@example.com');
    await h.connect('google', 'new');
    expect(await reason('new')).toBe('first_sync_running');
    await h.settle();
    expect((await ask([{ user_id: 'new' }])).status).toBe(200);

    await h.api('PATCH', `/v1/calendars/${(await calendarOf('new')).id}`, { synced: false });
    expect(await reason('new')).toBe('no_synced_calendars');
    await h.db.query(`UPDATE accounts SET status = 'needs_reconnect'`);
    expect(await reason('new')).toBe('needs_reconnect');
  });

  it('refuses ranges beyond what is synced', async () => {
    await setUp();
    const { status, body } = await ask([{ user_id: 'user-1' }], { end: at(24 * 400) });
    expect([status, body.error.code]).toEqual([422, 'outside_sync_window']);
  });
});

describe('calendars', () => {
  it('forgets events when syncing is turned off, and quietly returns when it is turned on', async () => {
    const { calendar, id } = await setUp();
    h.fake.put(calendar, google('e', 'E', 10, 11));
    await h.sync();
    h.received();
    await h.api('PATCH', `/v1/calendars/${id}`, { synced: false });
    expect((await h.db.query('SELECT 1 FROM events')).rowCount).toBe(0);
    expect(h.fake.channels.size).toBe(0);
    await h.sync();
    expect((await h.db.query('SELECT 1 FROM events')).rowCount).toBe(0);
    expect((await h.api('PATCH', `/v1/calendars/${id}`, { synced: true })).body.ready).toBe(false);
    await h.settle();
    expect((await h.db.query('SELECT 1 FROM events')).rowCount).toBe(1);
    expect(h.received().map((event) => event.type)).toEqual(['calendar.synced']);
  });
});

describe('webhooks', () => {
  it('retries until the receiver recovers, keeping the same ID', async () => {
    const { calendar } = await setUp();
    h.receiver.status = 500;
    h.fake.put(calendar, google('e', 'E', 10, 11));
    await h.sync();
    expect(h.received()).toEqual([]);
    const { body } = await h.api('GET', '/v1/deliveries?status=pending');
    expect(body.data).toMatchObject([{ type: 'event.created', attempts: 1, last_error: 'HTTP 500' }]);
    h.receiver.status = 200;
    await h.db.query('UPDATE webhook_deliveries SET next_attempt_at = now()');
    await deliverDue(h.ctx);
    expect(h.received().map((event) => event.type)).toEqual(['event.created']);
    expect((await h.api('GET', '/v1/deliveries?status=delivered')).body.data[0].event_id).toBe(body.data[0].event_id);
  });

  it('gives up in the end, and can be told to try again', async () => {
    const { calendar } = await setUp();
    h.receiver.status = 500;
    h.fake.put(calendar, google('e', 'E', 10, 11));
    await h.sync();
    for (let i = 0; i < 12; i++) {
      await h.db.query(`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'`);
      await deliverDue(h.ctx);
    }
    const { body } = await h.api('GET', '/v1/deliveries?status=failed');
    expect(body.data).toMatchObject([{ attempts: 9, next_attempt_at: null }]);
    h.receiver.status = 200;
    expect((await h.api('POST', `/v1/deliveries/${body.data[0].id}/retry`)).status).toBe(202);
    await h.settle();
    expect(h.received()).toHaveLength(1);
  });

  it('delivers each webhook once when several workers run', async () => {
    const { calendar } = await setUp();
    for (let i = 0; i < 30; i++) h.fake.put(calendar, google(`e${i}`, `E${i}`, 10, 11));
    h.receiver.status = 503;
    await h.sync();
    h.receiver.status = 200;
    await h.db.query('UPDATE webhook_deliveries SET next_attempt_at = now()');
    await Promise.all(Array.from({ length: 5 }, () => deliverDue(h.ctx)));
    await h.settle();
    const sequences = h.received().map((event) => event.sequence);
    expect(new Set(sequences).size).toBe(30);
    expect(sequences).toHaveLength(30);
  });
});

describe('server', () => {
  it('needs an API key under /v1 only', async () => {
    expect((await h.app.inject({ url: '/v1/webhooks' })).statusCode).toBe(401);
    expect((await h.app.inject({ url: '/v1/webhooks', headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
    expect((await h.app.inject({ url: '/healthz' })).statusCode).toBe(200);
  });

  it('publishes an OpenAPI document for every public route', async () => {
    const { paths } = (await h.app.inject({ url: '/docs/json' })).json();
    expect(Object.keys(paths)).toHaveLength(14);
    expect(Object.keys(paths).every((path) => path.startsWith('/v1/'))).toBe(true);
  });
});
