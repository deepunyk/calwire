import type { Config } from '../config.ts';
import { sha256 } from '../crypto.ts';
import { identityFrom, request, tokenRequest, type Failure } from './http.ts';
import { ProviderError, type Attendee, type EventChange, type EventInput, type Provider, type ProviderErrorKind, type UpsertChange } from './types.ts';

const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
];
const PAGE_SIZE = '1000';
const CHANNEL_TTL_SECONDS = String(7 * 24 * 3600);

type GoogleTime = { date?: string; dateTime?: string; timeZone?: string };
type GooglePerson = { email?: string; displayName?: string; self?: boolean; responseStatus?: string };
type GoogleEvent = {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: GoogleTime;
  end?: GoogleTime;
  transparency?: string;
  recurringEventId?: string;
  updated?: string;
  organizer?: GooglePerson;
  attendees?: GooglePerson[];
  hangoutLink?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  htmlLink?: string;
};

const RESPONSES: Record<string, Attendee['response']> = { accepted: 'accepted', declined: 'declined', tentative: 'tentative' };

function classify({ status, code }: Failure): ProviderErrorKind | null {
  if (status === 403 && /rateLimitExceeded|quotaExceeded|LimitsExceeded/i.test(code)) return 'rate_limited';
  return null;
}

export function normalizeGoogleEvent(event: GoogleEvent): EventChange {
  if (event.status === 'cancelled' || !event.start || !event.end) return { id: event.id, deleted: true };
  const allDay = Boolean(event.start.date);
  const attendees = (event.attendees ?? [])
    .filter((attendee) => attendee.email)
    .map((attendee) => ({
      email: attendee.email!,
      name: attendee.displayName ?? null,
      response: RESPONSES[attendee.responseStatus ?? ''] ?? 'pending',
      self: attendee.self ?? false,
    }));
  const declined = attendees.some((attendee) => attendee.self && attendee.response === 'declined');
  return {
    id: event.id,
    kind: event.recurringEventId ? 'occurrence' : 'single',
    seriesId: event.recurringEventId ?? null,
    updatedAt: event.updated ?? null,
    fields: {
      title: event.summary ?? null,
      description: event.description ?? null,
      location: event.location ?? null,
      start: allDay ? event.start.date! : new Date(event.start.dateTime!).toISOString(),
      end: allDay ? event.end.date! : new Date(event.end.dateTime!).toISOString(),
      allDay,
      timezone: event.start.timeZone ?? null,
      status: event.status === 'tentative' ? 'tentative' : 'confirmed',
      busy: event.transparency !== 'transparent' && !declined,
      organizer: event.organizer?.email ? { email: event.organizer.email, name: event.organizer.displayName ?? null } : null,
      attendees,
      meetingUrl: event.hangoutLink ?? event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri ?? null,
      url: event.htmlLink ?? null,
    },
  };
}

function toGoogle(input: EventInput, patch = false) {
  // PATCH merges, so the unused half of a time has to be nulled to switch between timed and all-day.
  const time = (value: string) =>
    input.allDay
      ? { date: value, ...(patch && { dateTime: null, timeZone: null }) }
      : { dateTime: value, timeZone: input.timezone ?? 'UTC', ...(patch && { date: null }) };
  return {
    ...(input.title !== undefined && { summary: input.title }),
    ...(input.description !== undefined && { description: input.description }),
    ...(input.location !== undefined && { location: input.location }),
    ...(input.start !== undefined && { start: time(input.start) }),
    ...(input.end !== undefined && { end: time(input.end) }),
    ...(input.busy !== undefined && { transparency: input.busy ? 'opaque' : 'transparent' }),
    ...(input.attendees && { attendees: input.attendees.map(({ email, name }) => ({ email, displayName: name })) }),
  };
}

function upserted(event: GoogleEvent): UpsertChange {
  const change = normalizeGoogleEvent(event);
  if (change.deleted) throw new ProviderError('conflict', 'This event was already created and then deleted');
  return change;
}

export function googleProvider(config: Config): Provider {
  const api = config.GOOGLE_API_URL;
  const client = { client_id: config.GOOGLE_CLIENT_ID!, client_secret: config.GOOGLE_CLIENT_SECRET! };
  const eventsUrl = (calendarId: string) => `${api}/calendars/${encodeURIComponent(calendarId)}/events`;
  const eventUrl = (calendarId: string, eventId: string) => `${eventsUrl(calendarId)}/${encodeURIComponent(eventId)}`;

  return {
    name: 'google',

    authUrl: ({ state, codeChallenge, redirectUri }) =>
      `${config.GOOGLE_AUTH_URL}?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPES.join(' '),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        // Google only returns a refresh token on a fresh consent.
        access_type: 'offline',
        prompt: 'consent',
      })}`,

    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const { tokens, scope, claims } = await tokenRequest(config.GOOGLE_TOKEN_URL, {
        ...client,
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      });
      // The consent screen lets people untick individual permissions.
      const granted = scope.split(' ');
      if (!SCOPES.slice(2).every((needed) => granted.includes(needed))) {
        throw new ProviderError('auth', 'Calendar access was not granted');
      }
      return { tokens, identity: identityFrom(claims.sub, claims.email) };
    },

    refresh: async (refreshToken) =>
      (await tokenRequest(config.GOOGLE_TOKEN_URL, { ...client, grant_type: 'refresh_token', refresh_token: refreshToken })).tokens,

    revoke: (refreshToken) => request(config.GOOGLE_REVOKE_URL, { method: 'POST', form: { token: refreshToken } }),

    async listCalendars(token) {
      type Entry = { id: string; summary?: string; summaryOverride?: string; timeZone?: string; primary?: boolean; accessRole: string };
      const calendars = [];
      let pageToken: string | undefined;
      do {
        const query = new URLSearchParams({ maxResults: '250', ...(pageToken && { pageToken }) });
        const page = await request<{ items?: Entry[]; nextPageToken?: string }>(`${api}/users/me/calendarList?${query}`, { token, classify });
        for (const entry of page.items ?? []) {
          calendars.push({
            id: entry.id,
            name: entry.summaryOverride ?? entry.summary ?? entry.id,
            timezone: entry.timeZone ?? 'UTC',
            primary: entry.primary ?? false,
            canWrite: entry.accessRole === 'owner' || entry.accessRole === 'writer',
          });
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
      return calendars;
    },

    async syncEvents(token, { calendarId, cursor, window, onPage }) {
      const changes: EventChange[] = [];
      let pageToken: string | undefined;
      for (;;) {
        const query = new URLSearchParams({
          singleEvents: 'true',
          maxResults: PAGE_SIZE,
          ...(cursor ? { syncToken: cursor } : { timeMin: window.start.toISOString(), timeMax: window.end.toISOString() }),
          ...(pageToken && { pageToken }),
        });
        const page = await request<{ items?: GoogleEvent[]; nextPageToken?: string; nextSyncToken?: string }>(`${eventsUrl(calendarId)}?${query}`, {
          token,
          classify: (failure) => (failure.status === 410 ? 'cursor_expired' : classify(failure)),
        });
        changes.push(...(page.items ?? []).map(normalizeGoogleEvent));
        if (!page.nextPageToken) {
          if (!page.nextSyncToken) throw new ProviderError('temporary', 'Google returned no sync token');
          return { changes, cursor: page.nextSyncToken };
        }
        pageToken = page.nextPageToken;
        await onPage();
      }
    },

    async createEvent(token, calendarId, input, idempotencyKey) {
      // A client-chosen ID makes a retried create collide instead of booking twice.
      const id = sha256(`${calendarId}\n${idempotencyKey}`);
      try {
        return upserted(
          await request(`${eventsUrl(calendarId)}?sendUpdates=all`, { method: 'POST', token, classify, json: { ...toGoogle(input), id } }),
        );
      } catch (error) {
        if (!(error instanceof ProviderError) || error.kind !== 'conflict') throw error;
        return upserted(await request(eventUrl(calendarId, id), { token, classify }));
      }
    },

    updateEvent: async (token, calendarId, eventId, input) =>
      upserted(await request(`${eventUrl(calendarId, eventId)}?sendUpdates=all`, { method: 'PATCH', token, classify, json: toGoogle(input, true) })),

    deleteEvent: (token, calendarId, eventId) =>
      request(`${eventUrl(calendarId, eventId)}?sendUpdates=all`, { method: 'DELETE', token, classify }),

    async subscribe(token, calendarId, { id, secret, address }) {
      let unsupported = false;
      try {
        const channel = await request<{ id: string; resourceId: string; expiration?: string }>(`${eventsUrl(calendarId)}/watch`, {
          method: 'POST',
          token,
          json: { id, token: secret, type: 'web_hook', address, params: { ttl: CHANNEL_TTL_SECONDS } },
          classify: (failure) => {
            unsupported = failure.code === 'pushNotSupportedForRequestedResource';
            return classify(failure);
          },
        });
        const expiresAt = new Date(channel.expiration ? Number(channel.expiration) : Date.now() + 24 * 3600_000);
        return { subscriptionId: channel.id, resourceId: channel.resourceId, expiresAt };
      } catch (error) {
        if (unsupported) return null;
        throw error;
      }
    },

    unsubscribe: (token, { subscriptionId, resourceId }) =>
      request(`${api}/channels/stop`, { method: 'POST', token, classify, json: { id: subscriptionId, resourceId } }),
  };
}
