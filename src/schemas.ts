import { IANAZone } from 'luxon';
import { z } from 'zod';
import { EVENT_TYPES } from './webhooks.ts';

export const instant = z.iso.datetime({ offset: true });
export const timezone = z.string().refine((zone) => IANAZone.isValidZone(zone), 'must be an IANA time zone, like Europe/Berlin');
export const providerName = z.enum(['google', 'microsoft']);
export const idParam = z.object({ id: z.uuid() });
export const list = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item) });

export const account = z.object({
  id: z.uuid(),
  user_id: z.string(),
  provider: providerName,
  email: z.string().nullable(),
  status: z.enum(['active', 'needs_reconnect']),
  last_error: z.string().nullable(),
  created_at: z.string(),
});

export const calendar = z.object({
  id: z.uuid(),
  account_id: z.uuid(),
  name: z.string(),
  timezone: z.string(),
  primary: z.boolean(),
  can_write: z.boolean(),
  synced: z.boolean().describe('Whether events are synced and counted in availability'),
  ready: z.boolean().describe('True once the first sync has finished'),
  last_synced_at: z.string().nullable(),
  last_error: z.string().nullable(),
});

const person = z.object({ email: z.string(), name: z.string().nullable() });
export const event = z.object({
  id: z.uuid(),
  calendar_id: z.uuid(),
  provider_event_id: z.string(),
  series_id: z.string().nullable().describe('Shared by all occurrences of a recurring event'),
  title: z.string().nullable(),
  description: z.string().nullable(),
  location: z.string().nullable(),
  start: z.string().describe('UTC instant, or a date when all_day is true'),
  end: z.string().describe('UTC instant, or an exclusive end date when all_day is true'),
  all_day: z.boolean(),
  timezone: z.string().nullable(),
  status: z.enum(['confirmed', 'tentative']),
  busy: z.boolean(),
  organizer: person.nullable(),
  attendees: z.array(person.extend({ response: z.enum(['accepted', 'declined', 'tentative', 'pending']), self: z.boolean() })),
  meeting_url: z.string().nullable(),
  url: z.string().nullable(),
});

const eventFields = z.strictObject({
  title: z.string().max(1000).optional(),
  description: z.string().max(8000).nullable().optional(),
  location: z.string().max(1000).nullable().optional(),
  start: z.union([instant, z.iso.date()]).optional(),
  end: z.union([instant, z.iso.date()]).optional(),
  all_day: z.boolean().optional().describe('When true, start and end are dates and end is exclusive'),
  timezone: timezone.optional().describe('Zone the event is shown in. Defaults to UTC'),
  busy: z.boolean().optional(),
  attendees: z.array(z.object({ email: z.email(), name: z.string().optional() })).max(200).optional().describe('The provider emails invitations'),
});

type Times = { start?: string | undefined; end?: string | undefined; all_day?: boolean | undefined; timezone?: string | undefined };
function checkTimes({ start, end, all_day, timezone: zone }: Times, issue: z.RefinementCtx) {
  const fail = (message: string, path: string) => issue.addIssue({ code: 'custom', message, path: [path] });
  if ((start === undefined) !== (end === undefined)) return fail('start and end must be sent together', 'end');
  if (start === undefined || end === undefined) {
    if (all_day !== undefined || zone !== undefined) fail('changing all_day or timezone needs start and end too', 'start');
    return;
  }
  for (const [name, value] of Object.entries({ start, end })) {
    if ((value.length === 10) !== (all_day ?? false)) return fail(all_day ? 'must be a date for all-day events' : 'must be a date and time with an offset', name);
  }
  if (Date.parse(end) <= Date.parse(start)) fail('end must be after start', 'end');
}

export const createEvent = eventFields
  .extend({ calendar_id: z.uuid(), title: z.string().max(1000), start: z.union([instant, z.iso.date()]), end: z.union([instant, z.iso.date()]) })
  .superRefine(checkTimes);
export const updateEvent = eventFields.superRefine(checkTimes);

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'must be HH:MM');
const workingHours = z.object({
  timezone,
  days: z.array(z.int().min(1).max(7)).min(1).default([1, 2, 3, 4, 5]).describe('1 is Monday, 7 is Sunday'),
  start: time.default('09:00'),
  end: time.default('17:00').describe('An end at or before start runs into the next day'),
});

const participant = z
  .object({
    user_id: z.string().optional().describe('Every synced calendar this user has connected'),
    account_id: z.uuid().optional(),
    calendar_id: z.uuid().optional(),
  })
  .refine((value) => Object.values(value).filter((id) => id !== undefined).length === 1, 'needs exactly one of user_id, account_id or calendar_id');

const range = { start: instant, end: instant };
const inOrder = ({ start, end }: { start: string; end: string }) => Date.parse(end) > Date.parse(start);
export const interval = z.object({ start: z.string(), end: z.string() });

export const freeBusyRequest = z
  .object({ participants: z.array(participant).min(1).max(50), ...range })
  .refine(inOrder, { message: 'end must be after start', path: ['end'] });

export const availabilityRequest = z
  .object({
    participants: z.array(participant.safeExtend({ working_hours: workingHours.optional() })).min(1).max(50),
    ...range,
    duration_minutes: z.int().min(1).max(1440),
    interval_minutes: z.int().min(5).max(1440).default(30).describe('Gap between possible start times'),
    buffer_before_minutes: z.int().min(0).max(1440).default(0),
    buffer_after_minutes: z.int().min(0).max(1440).default(0),
    timezone: timezone.default('UTC').describe('Start times are rounded in this zone'),
    limit: z.int().min(1).max(1000).default(100),
  })
  .refine(inOrder, { message: 'end must be after start', path: ['end'] });

export const eventType = z.enum(EVENT_TYPES);
export const webhook = z.object({ id: z.uuid(), url: z.string(), event_types: z.array(z.string()), created_at: z.string() });
export const delivery = z.object({
  id: z.uuid(),
  webhook_id: z.uuid(),
  event_id: z.uuid(),
  type: z.string(),
  status: z.enum(['pending', 'delivered', 'failed']),
  attempts: z.int(),
  next_attempt_at: z.string().nullable(),
  last_error: z.string().nullable(),
  created_at: z.string(),
});
