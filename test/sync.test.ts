import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncNextAccount } from '../src/sync.ts';
import { at, day, google, outlook, start, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => void (h = await start()));
afterEach(() => h.close());

const events = async (range = { start: at(-24), end: at(24 * 30) }) => (await h.api('GET', `/v1/events?user_id=user-1&start=${range.start}&end=${range.end}`)).body.data;
const titles = async () => (await events()).map((event: { title: string }) => event.title);
const types = () => h.received().map((event) => event.type);
const calendars = async () => (await h.api('GET', '/v1/calendars?user_id=user-1')).body.data;

describe('Google', () => {
  it('syncs every page, then only announces real changes', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    for (let i = 0; i < 5; i++) h.fake.put(calendar, google(`e${i}`, `Meeting ${i}`, 10 + i, 11 + i));
    await h.connect('google');
    await h.settle();
    expect(await titles()).toEqual(['Meeting 0', 'Meeting 1', 'Meeting 2', 'Meeting 3', 'Meeting 4']);
    expect(types()).toEqual(['account.connected', 'calendar.synced']);

    h.fake.put(calendar, google('e1', 'Renamed', 11, 12));
    h.fake.put(calendar, google('new', 'New', 20, 21));
    h.fake.put(calendar, { id: 'e2', reminders: 'something we do not track' });
    h.fake.remove(calendar, 'e3');
    await h.sync();
    const received = h.received();
    expect(received.map((event) => [event.type, event.data.event.title]).sort()).toEqual([
      ['event.created', 'New'],
      ['event.deleted', 'Meeting 3'],
      ['event.updated', 'Renamed'],
    ]);
    expect(received[0]!.data).toMatchObject({ user_id: 'user-1', calendar_id: (await calendars())[0].id });

    await h.sync();
    expect(types()).toEqual([]);
  });

  it('recovers from an expired cursor and reports exactly what was missed', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    for (const id of ['keep', 'change', 'drop']) h.fake.put(calendar, google(id, id, 10, 11));
    await h.connect('google');
    await h.settle();
    h.received();

    h.fake.put(calendar, google('change', 'changed', 10, 11));
    h.fake.remove(calendar, 'drop');
    h.fake.expireCursors(calendar);
    await h.sync();
    expect(h.received().map((event) => [event.type, event.data.event.title]).sort()).toEqual([
      ['event.deleted', 'drop'],
      ['event.updated', 'changed'],
    ]);
    expect((await titles()).sort()).toEqual(['changed', 'keep']);
  });

  it('removes every occurrence when only the series is reported deleted', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    for (const i of [1, 2]) h.fake.put(calendar, google(`series_${i}`, 'Standup', 24 * i, 24 * i + 1, { recurringEventId: 'series' }));
    await h.connect('google');
    await h.settle();
    h.received();
    h.fake.remove(calendar, 'series');
    await h.sync();
    expect(types()).toEqual(['event.deleted', 'event.deleted']);
    expect(await titles()).toEqual([]);
  });

  it('stores all-day events as local days', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com', 'Asia/Kolkata');
    h.fake.put(calendar, { id: 'off', status: 'confirmed', summary: 'Leave', start: { date: day(2) }, end: { date: day(3) } });
    await h.connect('google');
    await h.settle();
    expect(await events()).toMatchObject([{ start: day(2), end: day(3), all_day: true, busy: true }]);
    const { body } = await h.api('POST', '/v1/free-busy', { participants: [{ user_id: 'user-1' }], start: at(24), end: at(24 * 5) });
    expect(body.data[0].busy).toEqual([{ start: at(48 - 5.5), end: at(72 - 5.5) }]);
  });

  it('treats an event moved out of the window as gone', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    h.fake.put(calendar, google('e', 'Someday', 10, 11));
    await h.connect('google');
    await h.settle();
    h.received();
    h.fake.put(calendar, google('e', 'Someday', 24 * 900, 24 * 900 + 1));
    await h.sync();
    expect(types()).toEqual(['event.deleted']);
  });

  it('does not report events that merely aged out when the window moves', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    h.fake.put(calendar, google('old', 'Old', -24 * 36, -24 * 36 + 1));
    h.fake.put(calendar, google('now', 'Now', 10, 11));
    await h.connect('google');
    await h.settle();
    h.received();
    // Two weeks later: the window has to move and the old event falls out of it.
    await h.db.query(`UPDATE calendars SET window_start = window_start - interval '14 days', window_end = window_end - interval '14 days'`);
    await h.db.query(`UPDATE events SET starts_at = starts_at - interval '14 days', ends_at = ends_at - interval '14 days' WHERE provider_event_id = 'old'`);
    calendar.events.delete('old');
    await h.sync();
    expect(types()).toEqual([]);
    expect((await h.db.query('SELECT provider_event_id FROM events')).rows).toEqual([{ provider_event_id: 'now' }]);
    const { rows } = await h.db.query(`SELECT window_end > now() + interval '370 days' AS moved FROM calendars`);
    expect(rows).toEqual([{ moved: true }]);
  });

  it('drops calendars the person deleted', async () => {
    const { person } = h.fake.addPerson('google', 'ada@example.com');
    h.fake.addCalendar(person, { id: 'side' });
    h.fake.addCalendar(person, { id: 'holidays', canWrite: false });
    await h.connect('google');
    await h.settle();
    expect((await calendars()).map((c: any) => [c.name, c.synced])).toEqual([['ada@example.com', true], ['holidays', false], ['side', true]]);
    h.received();
    person.calendars.delete('side');
    await h.sync();
    await h.settle();
    expect(types()).toEqual(['calendar.deleted']);
    expect(await calendars()).toHaveLength(2);
  });
});

describe('Outlook', () => {
  const series = (calendar: Parameters<typeof h.fake.put>[0]) => {
    h.fake.put(calendar, outlook('occ-1', '', 24, 25, { type: 'occurrence', seriesMasterId: 'master' }));
    h.fake.put(calendar, outlook('occ-2', '', 48, 49, { type: 'occurrence', seriesMasterId: 'master' }));
    h.fake.put(calendar, outlook('moved', 'Standup (moved)', 74, 75, { type: 'exception', seriesMasterId: 'master' }));
    // Listed last on purpose: the master can arrive after its occurrences, even on another page.
    h.fake.put(calendar, outlook('master', 'Standup', 0, 1, { type: 'seriesMaster', location: { displayName: 'Room 1' } }));
  };

  it('fills in occurrences from their series and passes on later changes', async () => {
    const { calendar } = h.fake.addPerson('microsoft', 'bob@example.com');
    series(calendar);
    await h.connect('microsoft');
    await h.settle();
    expect((await events()).map((event: any) => [event.title, event.location])).toEqual([['Standup', 'Room 1'], ['Standup', 'Room 1'], ['Standup (moved)', null]]);
    h.received();

    h.fake.put(calendar, { id: 'master', subject: 'Daily sync' });
    await h.sync();
    expect(h.received().map((event) => [event.type, event.data.event.title])).toEqual([['event.updated', 'Daily sync'], ['event.updated', 'Daily sync']]);
    expect(await titles()).toEqual(['Daily sync', 'Daily sync', 'Standup (moved)']);
  });

  it('merges partial changes instead of blanking what was left out', async () => {
    const { calendar } = h.fake.addPerson('microsoft', 'bob@example.com');
    h.fake.put(calendar, outlook('e', 'Review', 10, 11, { location: { displayName: 'Room 2' } }));
    await h.connect('microsoft');
    await h.settle();
    calendar.events.set('e', { id: 'e' }); // the next delta only carries the new title
    h.fake.put(calendar, { id: 'e', type: 'singleInstance', subject: 'Review v2' });
    await h.sync();
    expect(await events()).toMatchObject([{ title: 'Review v2', location: 'Room 2', start: at(10), timezone: 'Europe/Berlin' }]);
  });

  it('starts over when a change refers to an event it never saw', async () => {
    const { calendar } = h.fake.addPerson('microsoft', 'bob@example.com');
    await h.connect('microsoft');
    await h.settle();
    series(calendar);
    calendar.log.splice(calendar.log.indexOf('master'), 1); // the delta leaves the master out
    await h.sync();
    await h.settle();
    expect(await titles()).toEqual(['Standup', 'Standup', 'Standup (moved)']);
  });

  it('ignores removals of events it never stored, and handles expired cursors', async () => {
    const { calendar } = h.fake.addPerson('microsoft', 'bob@example.com');
    h.fake.put(calendar, outlook('e', 'Kept', 10, 11));
    await h.connect('microsoft');
    await h.settle();
    h.received();
    h.fake.remove(calendar, 'never-seen');
    await h.sync();
    h.fake.expireCursors(calendar);
    await h.sync();
    expect(types()).toEqual([]);
    expect(await titles()).toEqual(['Kept']);
  });

  it('keeps an all-day series on local days', async () => {
    const { calendar } = h.fake.addPerson('microsoft', 'bob@example.com');
    h.fake.put(calendar, outlook('m', 'On call', 0, 24, { type: 'seriesMaster', isAllDay: true }));
    h.fake.put(calendar, outlook('o', '', 48, 72, { type: 'occurrence', seriesMasterId: 'm' }));
    await h.connect('microsoft');
    await h.settle();
    expect(await events()).toMatchObject([{ title: 'On call', all_day: true, start: day(2), end: day(3) }]);
  });
});

describe('scheduling', () => {
  it.each(['google', 'microsoft'] as const)('%s notifications trigger a sync, and a forged one does not', async (provider) => {
    const { calendar } = h.fake.addPerson(provider, 'ada@example.com');
    await h.connect(provider);
    await h.settle();
    expect(h.fake.channels.size).toBe(1);
    h.received();
    h.fake.put(calendar, provider === 'google' ? google('e', 'Hi', 10, 11) : outlook('e', 'Hi', 10, 11));

    const channel = [...h.fake.channels.values()][0]!;
    const { secret } = channel;
    channel.secret = 'wrong';
    await h.fake.notify(calendar);
    expect(await syncNextAccount(h.ctx)).toBe(false);
    channel.secret = secret;
    for (let i = 0; i < 5; i++) await h.fake.notify(calendar);
    expect(await syncNextAccount(h.ctx)).toBe(true);
    expect(await syncNextAccount(h.ctx)).toBe(false); // five notifications, one sync
    await h.settle();
    expect(types()).toEqual(['event.created']);
  });

  it('replaces a subscription that is about to expire', async () => {
    h.fake.addPerson('google', 'ada@example.com');
    await h.connect('google');
    await h.settle();
    const [before] = [...h.fake.channels.keys()];
    await h.db.query(`UPDATE subscriptions SET expires_at = now() + interval '1 hour'`);
    await h.sync();
    expect(h.fake.channels.size).toBe(1);
    expect(h.fake.channels.has(before!)).toBe(false);
  });

  it('opens a new subscription when Microsoft drops the old one', async () => {
    const { calendar } = h.fake.addPerson('microsoft', 'bob@example.com');
    await h.connect('microsoft');
    await h.settle();
    await h.fake.notify(calendar, 'subscriptionRemoved');
    h.fake.channels.clear();
    await h.settle();
    expect(h.fake.channels.size).toBe(1);
  });

  it('syncs again when something changes while a sync is running', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    await h.connect('google');
    await h.settle();
    h.received();
    h.fake.intercept = async (call) => {
      if (!call.endsWith('/events')) return undefined;
      h.fake.intercept = null;
      // The running sync has already read the change log when this edit and its notification arrive.
      const stale = { items: [], nextSyncToken: String(calendar.log.length) };
      h.fake.put(calendar, google('late', 'Late', 10, 11));
      await h.fake.notify(calendar);
      return { status: 200, body: stale };
    };
    await h.db.query('UPDATE calendars SET next_sync_at = now()');
    await h.settle();
    expect(types()).toEqual(['event.created']);
  });

  it('never syncs one account twice at the same time', async () => {
    const { person } = h.fake.addPerson('google', 'ada@example.com');
    h.fake.addCalendar(person, { id: 'side' });
    await h.connect('google');
    await h.settle();
    const claims: boolean[] = [];
    h.fake.intercept = async (call) => {
      // The other calendar is still due, but its account is busy.
      if (call.endsWith('/events') && claims.length === 0) claims.push(await syncNextAccount(h.ctx));
      return undefined;
    };
    await h.sync();
    expect(claims).toEqual([false]);
  });

  it('catches a change made just before the first subscription opened', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    await h.connect('google');
    h.fake.intercept = (call) => {
      if (call.endsWith('/watch')) h.fake.put(calendar, google('gap', 'In the gap', 10, 11));
      return undefined;
    };
    await h.settle();
    expect(await titles()).toEqual(['In the gap']);
  });

  it('discards the result when another worker took over', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    await h.connect('google');
    await h.settle();
    h.received();
    h.fake.put(calendar, google('e', 'Once', 10, 11));
    h.fake.intercept = async (call) => {
      if (call.endsWith('/events')) await h.db.query('UPDATE accounts SET lease_token = gen_random_uuid()');
      return undefined;
    };
    await h.db.query('UPDATE calendars SET next_sync_at = now()');
    await syncNextAccount(h.ctx);
    expect(await titles()).toEqual([]);
    h.fake.intercept = null;
    await h.db.query('UPDATE accounts SET lease_until = now()');
    await h.sync();
    expect(types()).toEqual(['event.created']);
  });

  it('backs off for the whole account when throttled, and a notification does not cut that short', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    await h.connect('google');
    await h.settle();
    h.fake.intercept = (call) =>
      call.endsWith('/events') ? { status: 403, headers: { 'retry-after': '120' }, body: { error: { code: 403, message: 'Slow down', errors: [{ reason: 'userRateLimitExceeded' }] } } } : undefined;
    await h.db.query('UPDATE calendars SET next_sync_at = now()');
    expect(await syncNextAccount(h.ctx)).toBe(true);
    await h.fake.notify(calendar);
    expect(await syncNextAccount(h.ctx)).toBe(false);
    expect((await calendars())[0].last_error).toContain('userRateLimitExceeded');
    const { rows } = await h.db.query(`SELECT blocked_until > now() + interval '110 seconds' AS ok FROM accounts`);
    expect(rows).toEqual([{ ok: true }]);
  });

  it('keeps the cursor when saving fails, so nothing is lost', async () => {
    const { calendar } = h.fake.addPerson('google', 'ada@example.com');
    await h.connect('google');
    await h.settle();
    h.received();
    h.fake.put(calendar, google('e', 'Important', 10, 11));
    await h.db.query('ALTER TABLE webhook_events RENAME TO broken');
    await h.db.query('UPDATE calendars SET next_sync_at = now()');
    await syncNextAccount(h.ctx);
    expect(await titles()).toEqual([]);
    await h.db.query('ALTER TABLE broken RENAME TO webhook_events');
    await h.sync();
    expect(types()).toEqual(['event.created']);
  });
});

describe('tokens', () => {
  it('refreshes once, even when many requests need it together', async () => {
    h.fake.addPerson('microsoft', 'bob@example.com');
    await h.connect('microsoft');
    await h.settle();
    const [calendar] = await calendars();
    h.fake.expireAccessTokens();
    h.fake.calls.length = 0;
    h.fake.intercept = async (call) => {
      if (call.endsWith('/token')) await new Promise((resolve) => setTimeout(resolve, 100));
      return undefined;
    };
    const create = (hour: number) => h.api('POST', '/v1/events', { calendar_id: calendar.id, title: `E${hour}`, start: at(hour), end: at(hour + 1) });
    const results = await Promise.all([1, 2, 3, 4, 5].map(create));
    expect(results.map((result) => result.status)).toEqual([201, 201, 201, 201, 201]);
    expect(h.fake.calls.filter((call) => call.endsWith('/token'))).toHaveLength(1);
  });

  it('asks for a reconnect when access is revoked, and picks up where it left off after one', async () => {
    const { person, calendar } = h.fake.addPerson('google', 'ada@example.com');
    h.fake.put(calendar, google('e', 'Kept', 10, 11));
    const accountId = await h.connect('google');
    await h.settle();
    h.received();
    person.revoked = true;
    h.fake.expireAccessTokens();
    await h.sync();
    expect(types()).toEqual(['account.needs_reconnect']);
    expect((await h.api('GET', `/v1/accounts/${accountId}`)).body.status).toBe('needs_reconnect');
    expect(await syncNextAccount(h.ctx)).toBe(false);

    h.fake.put(calendar, google('missed', 'Missed', 12, 13));
    expect(await h.connect('google')).toBe(accountId);
    await h.settle();
    expect(types()).toEqual(['account.connected', 'event.created']);
    expect(await titles()).toEqual(['Kept', 'Missed']);
  });

  it('never stores tokens in the clear', async () => {
    const { person } = h.fake.addPerson('google', 'ada@example.com');
    await h.connect('google');
    const { rows } = await h.db.query('SELECT refresh_token, access_token FROM accounts');
    expect(JSON.stringify(rows)).not.toContain(person.refreshToken);
  });
});
