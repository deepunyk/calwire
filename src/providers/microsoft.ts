import { DateTime } from 'luxon';
import { findIana, findWindows } from 'windows-iana';
import type { Config } from '../config.ts';
import { sha256 } from '../crypto.ts';
import { identityFrom, request, tokenRequest, type Failure } from './http.ts';
import { ProviderError, type Attendee, type EventChange, type EventFields, type EventInput, type EventKind, type Provider, type ProviderErrorKind, type UpsertChange } from './types.ts';

const SCOPES = 'openid profile email offline_access Calendars.ReadWrite MailboxSettings.Read';
// All times in UTC, plain-text bodies.
const PREFER = 'outlook.timezone="UTC", outlook.body-content-type="text"';
const PAGE_SIZE = 200;
// Graph allows just under seven days.
const SUBSCRIPTION_MS = 6 * 24 * 3600_000;

type GraphTime = { dateTime: string; timeZone: string };
type GraphPerson = { emailAddress?: { address?: string; name?: string } };
type GraphEvent = {
  id: string;
  '@removed'?: unknown;
  type?: 'singleInstance' | 'occurrence' | 'exception' | 'seriesMaster';
  seriesMasterId?: string | null;
  subject?: string | null;
  body?: { content?: string } | null;
  location?: { displayName?: string } | null;
  start?: GraphTime;
  end?: GraphTime;
  isAllDay?: boolean;
  isCancelled?: boolean;
  isOrganizer?: boolean;
  originalStartTimeZone?: string;
  showAs?: string;
  responseStatus?: { response?: string };
  organizer?: GraphPerson | null;
  attendees?: (GraphPerson & { status?: { response?: string } })[];
  onlineMeeting?: { joinUrl?: string } | null;
  webLink?: string;
  lastModifiedDateTime?: string;
};

const KINDS: Record<string, EventKind> = { occurrence: 'occurrence', exception: 'exception', seriesMaster: 'master' };
const RESPONSES: Record<string, Attendee['response']> = {
  accepted: 'accepted',
  organizer: 'accepted',
  declined: 'declined',
  tentativelyAccepted: 'tentative',
};

/** Graph mostly speaks Windows time zone names; everything else here uses IANA. */
export function toIana(zone: string | undefined): string | null {
  if (!zone) return null;
  const name = findIana(zone as never)[0] ?? zone;
  return DateTime.utc().setZone(name).isValid ? name : null;
}

function classify({ status, code }: Failure): ProviderErrorKind | null {
  if (/TooManyRequests|ApplicationThrottled|ErrorExceeded/i.test(code)) return 'rate_limited';
  if (status === 403 && /MailboxConcurrency/i.test(code)) return 'rate_limited';
  return null;
}

const isExpiredCursor = ({ status, code }: Failure) => status === 410 || /syncState|resyncRequired/i.test(code);

/** Delta responses may omit anything that didn't change, so only fields that are present are returned. */
export function normalizeGraphEvent(event: GraphEvent): EventChange {
  if (event['@removed'] || event.isCancelled) return { id: event.id, deleted: true };
  const fields: Partial<EventFields> = {};
  const time = (value: GraphTime) =>
    event.isAllDay ? value.dateTime.slice(0, 10) : new Date(`${value.dateTime.slice(0, 23).replace(/Z$/, '')}Z`).toISOString();

  if (event.subject !== undefined) fields.title = event.subject || null;
  if (event.body !== undefined) fields.description = event.body?.content?.trim() || null;
  if (event.location !== undefined) fields.location = event.location?.displayName || null;
  if (event.isAllDay !== undefined) fields.allDay = event.isAllDay;
  if (event.start) fields.start = time(event.start);
  if (event.end) fields.end = time(event.end);
  if (event.originalStartTimeZone !== undefined) fields.timezone = toIana(event.originalStartTimeZone);
  if (event.showAs !== undefined) {
    const declined = event.responseStatus?.response === 'declined';
    fields.busy = !['free', 'workingElsewhere'].includes(event.showAs) && !declined;
    fields.status = event.showAs === 'tentative' ? 'tentative' : 'confirmed';
  }
  if (event.organizer !== undefined) {
    const address = event.organizer?.emailAddress;
    fields.organizer = address?.address ? { email: address.address, name: address.name || null } : null;
  }
  if (event.attendees !== undefined) {
    fields.attendees = event.attendees
      .filter((attendee) => attendee.emailAddress?.address)
      .map((attendee) => ({
        email: attendee.emailAddress!.address!,
        name: attendee.emailAddress!.name || null,
        response: RESPONSES[attendee.status?.response ?? ''] ?? 'pending',
        self: false, // Graph doesn't say; filled in from the account's address when stored
      }));
  }
  if (event.onlineMeeting !== undefined) fields.meetingUrl = event.onlineMeeting?.joinUrl ?? null;
  if (event.webLink !== undefined) fields.url = event.webLink;
  return {
    id: event.id,
    kind: KINDS[event.type ?? ''] ?? (event.seriesMasterId ? 'occurrence' : 'single'),
    seriesId: event.seriesMasterId ?? null,
    updatedAt: event.lastModifiedDateTime ?? null,
    fields,
  };
}

function toGraph(input: EventInput) {
  const zone = input.timezone ?? 'UTC';
  const time = (value: string) =>
    input.allDay
      ? { dateTime: `${value}T00:00:00`, timeZone: 'UTC' }
      : {
          dateTime: DateTime.fromISO(value, { zone }).toFormat("yyyy-MM-dd'T'HH:mm:ss"),
          timeZone: zone === 'UTC' ? 'UTC' : (findWindows(zone as never)[0] ?? zone),
        };
  return {
    ...(input.title !== undefined && { subject: input.title }),
    ...(input.description !== undefined && { body: { contentType: 'text', content: input.description ?? '' } }),
    ...(input.location !== undefined && { location: { displayName: input.location ?? '' } }),
    ...(input.start !== undefined && { start: time(input.start), isAllDay: input.allDay ?? false }),
    ...(input.end !== undefined && { end: time(input.end) }),
    ...(input.busy !== undefined && { showAs: input.busy ? 'busy' : 'free' }),
    ...(input.attendees && {
      attendees: input.attendees.map(({ email, name }) => ({ type: 'required', emailAddress: { address: email, name: name ?? email } })),
    }),
  };
}

function upserted(event: GraphEvent): UpsertChange {
  const change = normalizeGraphEvent(event);
  if (change.deleted) throw new ProviderError('conflict', 'The event has been cancelled');
  return change;
}

export function microsoftProvider(config: Config): Provider {
  const api = config.MICROSOFT_API_URL;
  const oauth = `${config.MICROSOFT_LOGIN_URL}/${config.MICROSOFT_TENANT}/oauth2/v2.0`;
  const client = { client_id: config.MICROSOFT_CLIENT_ID!, client_secret: config.MICROSOFT_CLIENT_SECRET!, scope: SCOPES };
  const calendarUrl = (calendarId: string) => `${api}/me/calendars/${encodeURIComponent(calendarId)}`;
  const eventUrl = (calendarId: string, eventId: string) => `${calendarUrl(calendarId)}/events/${encodeURIComponent(eventId)}`;
  const headers = { prefer: PREFER };

  return {
    name: 'microsoft',

    authUrl: ({ state, codeChallenge, redirectUri }) =>
      `${oauth}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        response_mode: 'query',
        scope: SCOPES,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        prompt: 'select_account',
      })}`,

    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const { tokens, scope, claims } = await tokenRequest(`${oauth}/token`, {
        ...client,
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      });
      if (!/Calendars\.ReadWrite/i.test(scope)) throw new ProviderError('auth', 'Calendar access was not granted');
      const id = claims.oid && claims.tid ? `${claims.tid}.${claims.oid}` : claims.sub;
      return { tokens, identity: identityFrom(id, claims.email ?? claims.preferred_username) };
    },

    refresh: async (refreshToken) =>
      (await tokenRequest(`${oauth}/token`, { ...client, grant_type: 'refresh_token', refresh_token: refreshToken })).tokens,

    // Graph has no way for an app to revoke only its own grant.
    revoke: async () => {},

    async listCalendars(token) {
      type Entry = { id: string; name: string; isDefaultCalendar?: boolean; canEdit?: boolean };
      // Personal Outlook.com accounts may not expose mailbox settings.
      const timezone = await request<{ value?: string }>(`${api}/me/mailboxSettings/timeZone`, { token, classify })
        .then((settings) => toIana(settings.value) ?? 'UTC')
        .catch((error: unknown) => {
          if (error instanceof ProviderError && (error.kind === 'invalid' || error.kind === 'not_found')) return 'UTC';
          throw error;
        });
      const calendars = [];
      let next: string | undefined = `${api}/me/calendars?$top=100`;
      while (next) {
        const page: { value: Entry[]; '@odata.nextLink'?: string } = await request(checkOrigin(next), { token, classify });
        for (const entry of page.value) {
          calendars.push({ id: entry.id, name: entry.name, timezone, primary: entry.isDefaultCalendar ?? false, canWrite: entry.canEdit ?? false });
        }
        next = page['@odata.nextLink'];
      }
      return calendars;
    },

    async syncEvents(token, { calendarId, cursor, window, onPage }) {
      const range = new URLSearchParams({ startDateTime: window.start.toISOString(), endDateTime: window.end.toISOString() });
      const changes: EventChange[] = [];
      let url = cursor ?? `${calendarUrl(calendarId)}/calendarView/delta?${range}`;
      for (;;) {
        const page = await request<{ value: GraphEvent[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string }>(checkOrigin(url), {
          token,
          headers: { prefer: `${PREFER}, odata.maxpagesize=${PAGE_SIZE}` },
          classify: (failure) => (isExpiredCursor(failure) ? 'cursor_expired' : classify(failure)),
        });
        changes.push(...page.value.map(normalizeGraphEvent));
        if (page['@odata.deltaLink']) return { changes, cursor: page['@odata.deltaLink'] };
        if (!page['@odata.nextLink']) throw new ProviderError('temporary', 'Graph returned neither a next link nor a delta link');
        url = page['@odata.nextLink'];
        await onPage();
      }
    },

    createEvent: async (token, calendarId, input, idempotencyKey) =>
      upserted(
        await request(`${calendarUrl(calendarId)}/events`, {
          method: 'POST',
          token,
          classify,
          headers,
          json: { ...toGraph(input), transactionId: sha256(`${calendarId}\n${idempotencyKey}`) },
        }),
      ),

    updateEvent: async (token, calendarId, eventId, input) =>
      upserted(await request(eventUrl(calendarId, eventId), { method: 'PATCH', token, classify, headers, json: toGraph(input) })),

    deleteEvent: (token, calendarId, eventId) => request(eventUrl(calendarId, eventId), { method: 'DELETE', token, classify }),

    async subscribe(token, calendarId, { secret, address }) {
      const subscription = await request<{ id: string; expirationDateTime: string }>(`${api}/subscriptions`, {
        method: 'POST',
        token,
        classify,
        json: {
          changeType: 'created,updated,deleted',
          resource: `me/calendars/${calendarId}/events`,
          notificationUrl: address,
          lifecycleNotificationUrl: address,
          clientState: secret,
          expirationDateTime: new Date(Date.now() + SUBSCRIPTION_MS).toISOString(),
        },
      });
      return { subscriptionId: subscription.id, resourceId: null, expiresAt: new Date(subscription.expirationDateTime) };
    },

    unsubscribe: (token, { subscriptionId }) =>
      request(`${api}/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: 'DELETE', token, classify }),
  };

  /** Graph hands back full URLs to follow. Never send a token anywhere else. */
  function checkOrigin(url: string): string {
    if (new URL(url).origin !== new URL(api).origin) throw new ProviderError('invalid', 'Graph returned a link to another host');
    return url;
  }
}
