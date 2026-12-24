import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DateTime } from 'luxon';
import { findIana } from 'windows-iana';

/**
 * In-memory stand-ins for the parts of Google Calendar and Microsoft Graph that Calwire uses.
 * They copy the behaviour that is easy to get wrong: paging, change cursors that expire, occurrences sent
 * without details, refresh tokens that rotate, throttling, and notifications that carry no data.
 */

type Json = Record<string, any>;
type Calendar = { id: string; name: string; canWrite: boolean; primary: boolean; timezone: string; events: Map<string, Json>; log: string[]; minCursor: number };
type Person = { name: 'google' | 'microsoft'; sub: string; email: string; calendars: Map<string, Calendar>; refreshToken: string; revoked: boolean };
type Channel = { id: string; person: Person; calendar: Calendar; address: string; secret: string };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

export class FakeProviders {
  url = '';
  people = new Map<string, Person>();
  channels = new Map<string, Channel>();
  /** Requests served, for assertions like "this took one refresh". */
  calls: string[] = [];
  /** Consulted before every API request. Return a reply to inject a failure. */
  intercept: ((call: string) => Reply | undefined | Promise<Reply | undefined>) | null = null;
  pageSize = 2;
  /** The person who "signs in" on the next authorize request. */
  nextPerson: Record<'google' | 'microsoft', string> = { google: '', microsoft: '' };
  grantedGoogleScope: string | null = null;
  #codes = new Map<string, Person>();
  #tokens = new Map<string, Person>();
  #refreshTokens = new Map<string, Person>();
  #server: Server;

  constructor() {
    this.#server = createServer((req, res) => {
      void this.#handle(req, res).catch((error: Error) => {
        res.writeHead(500).end(JSON.stringify({ error: { message: error.message } }));
      });
    });
  }

  async start(port = 0, host = '127.0.0.1'): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(port, host, resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  env(): Record<string, string> {
    return {
      GOOGLE_CLIENT_ID: 'fake',
      GOOGLE_CLIENT_SECRET: 'fake',
      GOOGLE_AUTH_URL: `${this.url}/google/authorize`,
      GOOGLE_TOKEN_URL: `${this.url}/google/token`,
      GOOGLE_REVOKE_URL: `${this.url}/google/revoke`,
      GOOGLE_API_URL: `${this.url}/google/api`,
      MICROSOFT_CLIENT_ID: 'fake',
      MICROSOFT_CLIENT_SECRET: 'fake',
      MICROSOFT_LOGIN_URL: `${this.url}/microsoft`,
      MICROSOFT_API_URL: `${this.url}/graph`,
    };
  }

  addPerson(name: Person['name'], email: string, timezone = 'UTC'): { person: Person; calendar: Calendar } {
    const person: Person = { name, sub: `${name}-${email}`, email, calendars: new Map(), refreshToken: '', revoked: false };
    this.people.set(person.sub, person);
    this.nextPerson[name] = person.sub;
    return { person, calendar: this.addCalendar(person, { id: email, name: email, primary: true, timezone }) };
  }

  addCalendar(person: Person, options: Partial<Calendar> & { id: string }): Calendar {
    const calendar = { name: options.id, canWrite: true, primary: false, timezone: 'UTC', events: new Map(), log: [], minCursor: 0, ...options };
    person.calendars.set(calendar.id, calendar);
    return calendar;
  }

  /** Saves an event in the provider's own format, as if its owner had edited it. */
  put(calendar: Calendar, event: Json & { id: string }): void {
    calendar.events.set(event.id, { ...calendar.events.get(event.id), ...event, ...stamp() });
    calendar.log.push(event.id);
  }

  remove(calendar: Calendar, id: string): void {
    const event = calendar.events.get(id);
    if (event) calendar.events.set(id, { ...event, status: 'cancelled', gone: true, ...stamp() });
    calendar.log.push(id);
  }

  expireCursors(calendar: Calendar): void {
    calendar.log.push(''); // so that cursors issued from now on are newer than the expired ones
    calendar.minCursor = calendar.log.length;
  }

  expireAccessTokens(): void {
    this.#tokens.clear();
  }

  async notify(calendar: Calendar, lifecycleEvent?: string): Promise<number> {
    const channels = [...this.channels.values()].filter((channel) => channel.calendar === calendar);
    for (const { id, person, address, secret } of channels) {
      if (person.name === 'google') {
        await fetch(address, { method: 'POST', headers: { 'x-goog-channel-id': id, 'x-goog-channel-token': secret, 'x-goog-resource-state': 'exists' } });
      } else {
        const value = [{ subscriptionId: id, clientState: secret, ...(lifecycleEvent && { lifecycleEvent }) }];
        await fetch(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }) });
      }
    }
    return channels.length;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.url);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const isForm = req.headers['content-type']?.includes('form');
    const body: Json = !raw ? {} : isForm ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
    const call = `${req.method} ${decodeURIComponent(url.pathname)}`;
    this.calls.push(call);
    const reply = (await this.intercept?.(call)) ?? (await this.#route(req.method!, url, body, req.headers.authorization?.slice(7)));
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
  }

  async #route(method: string, url: URL, body: Json, token: string | undefined): Promise<Reply> {
    const path = url.pathname.split('/').slice(1).map(decodeURIComponent);
    if (path.at(-1) === 'authorize') return this.#authorize(path[0] as Person['name'], url);
    if (path.at(-1) === 'token') return this.#token(path[0] as Person['name'], body);
    if (path[0] === 'google' && path[1] === 'revoke') {
      // Any token takes down the person's whole grant, including newer tokens.
      const owner = this.#refreshTokens.get(body.token);
      if (owner) owner.revoked = true;
      return { status: 200, body: {} };
    }
    const person = token && this.#tokens.get(token);
    if (!person) return { status: 401, body: { error: { code: 401, message: 'Invalid credentials' } } };
    return path[0] === 'google' ? this.#google(person, method, path.slice(2), url, body) : this.#graph(person, method, path.slice(1), url, body);
  }

  #authorize(name: Person['name'], url: URL): Reply {
    const person = this.people.get(this.nextPerson[name]);
    if (!person) return { status: 400, body: { error: 'nobody to sign in' } };
    const code = randomUUID();
    this.#codes.set(code, person);
    const back = new URL(url.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state')!);
    return { status: 302, headers: { location: back.toString() } };
  }

  #token(name: Person['name'], body: Json): Reply {
    let person: Person | undefined;
    if (body.grant_type === 'authorization_code') {
      person = this.#codes.get(body.code);
      this.#codes.delete(body.code);
      if (person) person.revoked = false;
    } else {
      person = [...this.people.values()].find((candidate) => candidate.refreshToken === body.refresh_token && !candidate.revoked);
    }
    if (!person) return { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } };
    const access = randomUUID();
    this.#tokens.set(access, person);
    // Microsoft hands out a new refresh token every time and this one rejects the old. Google only does so on consent.
    const rotate = name === 'microsoft' || body.grant_type === 'authorization_code';
    if (rotate) {
      person.refreshToken = randomUUID();
      this.#refreshTokens.set(person.refreshToken, person);
    }
    const scope =
      name === 'google'
        ? (this.grantedGoogleScope ?? 'openid https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly')
        : 'openid Calendars.ReadWrite MailboxSettings.Read';
    const claims = Buffer.from(JSON.stringify({ sub: person.sub, email: person.email })).toString('base64url');
    return { status: 200, body: { access_token: access, expires_in: 3600, scope, id_token: `x.${claims}.x`, ...(rotate && { refresh_token: person.refreshToken }) } };
  }

  #google(person: Person, method: string, path: string[], url: URL, body: Json): Reply {
    if (path[0] === 'users') {
      const items = [...person.calendars.values()].map((calendar) => ({
        id: calendar.id,
        summary: calendar.name,
        timeZone: calendar.timezone,
        primary: calendar.primary,
        accessRole: calendar.canWrite ? 'owner' : 'reader',
      }));
      return { status: 200, body: { items } };
    }
    if (path[0] === 'channels') {
      this.channels.delete(body.id);
      return { status: 204 };
    }
    const calendar = person.calendars.get(path[1]!);
    if (!calendar) return { status: 404, body: { error: { code: 404, message: 'Not Found', errors: [{ reason: 'notFound' }] } } };
    const id = path[3];
    if (id === 'watch') {
      this.channels.set(body.id, { id: body.id, person, calendar, address: body.address, secret: body.token });
      return { status: 200, body: { id: body.id, resourceId: 'resource', expiration: String(Date.now() + 7 * 24 * 3600_000) } };
    }
    if (id) return this.#single(calendar, method, id, body);
    if (method === 'POST') {
      if (calendar.events.has(body.id)) return { status: 409, body: { error: { code: 409, message: 'Exists', errors: [{ reason: 'duplicate' }] } } };
      this.put(calendar, { status: 'confirmed', ...body, id: body.id ?? randomUUID() });
      return { status: 200, body: calendar.events.get(body.id) };
    }

    const syncToken = url.searchParams.get('syncToken');
    if (syncToken && Number(syncToken) < calendar.minCursor) return { status: 410, body: { error: { code: 410, message: 'Sync token is no longer valid', errors: [{ reason: 'fullSyncRequired' }] } } };
    const { events, next, cursor } = this.#page(calendar, syncToken, url.searchParams.get('pageToken'));
    const items = events
      .filter((event) => syncToken || (!event.gone && inWindow(googleTime(event.start), googleTime(event.end), url.searchParams.get('timeMin'), url.searchParams.get('timeMax'))))
      .map((event) => (event.gone ? { id: event.id, status: 'cancelled' } : event));
    return { status: 200, body: { items, ...(next ? { nextPageToken: next } : { nextSyncToken: cursor }) } };
  }

  async #graph(person: Person, method: string, path: string[], url: URL, body: Json): Promise<Reply> {
    if (path[0] === 'subscriptions') {
      if (method === 'DELETE') {
        this.channels.delete(path[1]!);
        return { status: 204 };
      }
      const calendar = person.calendars.get(body.resource.split('/')[2])!;
      const check = await fetch(`${body.notificationUrl}?validationToken=${encodeURIComponent('check: <me> & more')}`, { method: 'POST' });
      if ((await check.text()) !== 'check: <me> & more') return { status: 400, body: { error: { code: 'ValidationError', message: 'Validation failed' } } };
      const id = randomUUID();
      this.channels.set(id, { id, person, calendar, address: body.notificationUrl, secret: body.clientState });
      return { status: 201, body: { id, expirationDateTime: body.expirationDateTime } };
    }
    if (path[1] === 'mailboxSettings') return { status: 200, body: { value: 'Pacific Standard Time' } };
    if (path[1] === 'calendars' && !path[2]) {
      const value = [...person.calendars.values()].map((calendar) => ({ id: calendar.id, name: calendar.name, isDefaultCalendar: calendar.primary, canEdit: calendar.canWrite }));
      return { status: 200, body: { value } };
    }
    const calendar = person.calendars.get(path[2]!);
    if (!calendar) return { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'Not found' } } };
    if (path[3] === 'events') {
      for (const key of ['start', 'end']) if (body[key]) body[key] = graphUtc(body[key]);
      if (path[4]) return this.#single(calendar, method, path[4], body);
      const repeated = [...calendar.events.values()].find((event) => event.transactionId === body.transactionId);
      if (repeated) return { status: 201, body: repeated };
      const id = randomUUID();
      this.put(calendar, { type: 'singleInstance', isAllDay: false, showAs: 'busy', ...body, id });
      return { status: 201, body: calendar.events.get(id) };
    }

    const delta = url.searchParams.get('$deltatoken');
    if (delta && Number(delta) < calendar.minCursor) return { status: 410, body: { error: { code: 'syncStateNotFound', message: 'The sync state was not found' } } };
    const { events, next, cursor } = this.#page(calendar, delta, url.searchParams.get('$skiptoken'));
    const value = events
      .filter((event) => delta || !event.gone)
      .map((event) => {
        if (event.gone) return { id: event.id, '@removed': { reason: 'deleted' } };
        if (event.type !== 'occurrence') return event;
        return { id: event.id, type: 'occurrence', seriesMasterId: event.seriesMasterId, start: event.start, end: event.end };
      });
    const link = new URL(`${this.url}${url.pathname}`);
    link.searchParams.set(next ? '$skiptoken' : '$deltatoken', next ?? cursor);
    if (next && delta) link.searchParams.set('$deltatoken', delta);
    return { status: 200, body: { value, [next ? '@odata.nextLink' : '@odata.deltaLink']: link.toString() } };
  }

  #single(calendar: Calendar, method: string, id: string, body: Json): Reply {
    const event = calendar.events.get(id);
    if (!event || (event.gone && method !== 'GET')) return { status: 404, body: { error: { code: 404, message: 'Not Found' } } };
    if (method === 'DELETE') {
      this.remove(calendar, id);
      return { status: 204 };
    }
    if (method === 'PATCH') this.put(calendar, { ...withoutNulls(event, body), id });
    return { status: 200, body: calendar.events.get(id) };
  }

  /** The cursor is a position in the calendar's change log. */
  #page(calendar: Calendar, since: string | null, pageToken: string | null) {
    const ids = since === null ? [...calendar.events.keys()] : [...new Set(calendar.log.slice(Number(since)))].filter(Boolean);
    // The first page fixes where the next round starts, so edits made while paging aren't skipped.
    const [offset, end] = pageToken ? (pageToken.split(':').map(Number) as [number, number]) : [0, calendar.log.length];
    const events = ids.slice(offset, offset + this.pageSize).map((id) => ({ id, ...calendar.events.get(id) }) as Json);
    const next = offset + this.pageSize < ids.length ? `${offset + this.pageSize}:${end}` : null;
    return { events, next, cursor: String(end) };
  }
}

let clock = 0;
function stamp(): Json {
  // Strictly increasing, even when two edits share a millisecond.
  clock = Math.max(clock + 1, Date.now());
  const now = new Date(clock).toISOString();
  return { updated: now, lastModifiedDateTime: now };
}

/** Graph answers in the zone the Prefer header asks for, whatever zone the event was written in. */
function graphUtc({ dateTime, timeZone }: Json): Json {
  const zone = findIana(timeZone)[0] ?? timeZone;
  return { dateTime: DateTime.fromISO(dateTime, { zone }).toUTC().toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'0000'"), timeZone: 'UTC' };
}

const googleTime = (time: Json): string => time.dateTime ?? time.date;

function inWindow(start: string, end: string, min: string | null, max: string | null): boolean {
  return (!min || Date.parse(end) > Date.parse(min)) && (!max || Date.parse(start) < Date.parse(max));
}

/** PATCH semantics: null clears a field, including inside start and end. */
function withoutNulls(event: Json, patch: Json): Json {
  const merged: Json = { ...event };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'start' || key === 'end') merged[key] = Object.fromEntries(Object.entries({ ...event[key], ...value }).filter(([, part]) => part !== null));
    else merged[key] = value ?? undefined;
  }
  return merged;
}
