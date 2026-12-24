export type ProviderName = 'google' | 'microsoft';

export type Attendee = { email: string; name: string | null; response: 'accepted' | 'declined' | 'tentative' | 'pending'; self: boolean };

/** The provider-neutral part of an event. Stored as JSON and returned by the API. */
export type EventFields = {
  title: string | null;
  description: string | null;
  location: string | null;
  /** Timed events: ISO instants in UTC. All-day events: dates, with an exclusive end. */
  start: string;
  end: string;
  allDay: boolean;
  timezone: string | null;
  status: 'confirmed' | 'tentative';
  busy: boolean;
  organizer: { email: string; name: string | null } | null;
  attendees: Attendee[];
  meetingUrl: string | null;
  url: string | null;
};

export type EventKind = 'single' | 'occurrence' | 'exception' | 'master';

/** Fields a provider left out of a change are absent from `fields`, which is not the same as null. */
export type EventChange =
  | { id: string; deleted: true }
  | { id: string; deleted?: false; kind: EventKind; seriesId: string | null; updatedAt: string | null; fields: Partial<EventFields> };

export type UpsertChange = Exclude<EventChange, { deleted: true }>;

export type Tokens = { accessToken: string; refreshToken: string | null; expiresAt: Date };
export type Identity = { id: string; email: string | null };
export type CalendarInfo = { id: string; name: string; timezone: string; primary: boolean; canWrite: boolean };
export type Window = { start: Date; end: Date };

export type EventInput = {
  title?: string | undefined;
  description?: string | null | undefined;
  location?: string | null | undefined;
  start?: string | undefined;
  end?: string | undefined;
  allDay?: boolean | undefined;
  timezone?: string | undefined;
  busy?: boolean | undefined;
  attendees?: { email: string; name?: string | undefined }[] | undefined;
};

export type SubscriptionRequest = { id: string; secret: string; address: string };
export type SubscriptionResult = { subscriptionId: string; resourceId: string | null; expiresAt: Date };

export interface Provider {
  name: ProviderName;
  authUrl(params: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchangeCode(params: { code: string; codeVerifier: string; redirectUri: string }): Promise<{ tokens: Tokens; identity: Identity }>;
  refresh(refreshToken: string): Promise<Tokens>;
  revoke(refreshToken: string): Promise<void>;
  listCalendars(token: string): Promise<CalendarInfo[]>;
  /** Without a cursor this is a full sync of the window. Throws `cursor_expired` when the cursor is no longer valid. */
  syncEvents(
    token: string,
    params: { calendarId: string; cursor: string | null; window: Window; onPage: () => Promise<void> },
  ): Promise<{ changes: EventChange[]; cursor: string }>;
  createEvent(token: string, calendarId: string, input: EventInput, idempotencyKey: string): Promise<UpsertChange>;
  updateEvent(token: string, calendarId: string, eventId: string, input: EventInput): Promise<UpsertChange>;
  deleteEvent(token: string, calendarId: string, eventId: string): Promise<void>;
  /** Returns null when the calendar can't push changes, so it is polled instead. */
  subscribe(token: string, calendarId: string, request: SubscriptionRequest): Promise<SubscriptionResult | null>;
  unsubscribe(token: string, subscription: { subscriptionId: string; resourceId: string | null }): Promise<void>;
}

export type ProviderErrorKind = 'auth' | 'grant_revoked' | 'rate_limited' | 'not_found' | 'cursor_expired' | 'conflict' | 'invalid' | 'temporary';

export class ProviderError extends Error {
  kind: ProviderErrorKind;
  retryAfterMs: number | null;
  constructor(kind: ProviderErrorKind, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}
