import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { findSlots, intersectRanges, mergeRanges, subtractRanges, workingRanges, type Range, type SlotOptions } from '../src/availability.ts';

const t = (iso: string) => Date.parse(iso);
const range = (start: string, end: string): Range => ({ start: t(start), end: t(end) });
const starts = (slots: Range[]) => slots.map((slot) => new Date(slot.start).toISOString().slice(11, 16));
const options = (overrides: Partial<SlotOptions>): SlotOptions => ({
  range: range('2026-06-01T09:00Z', '2026-06-01T12:00Z'),
  participants: [{ busy: [] }],
  durationMinutes: 60,
  intervalMinutes: 60,
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  timezone: 'UTC',
  limit: 100,
  ...overrides,
});

describe('findSlots', () => {
  it('returns slots between meetings, where touching a meeting is fine', () => {
    const busy = [range('2026-06-01T10:00Z', '2026-06-01T11:00Z')];
    expect(starts(findSlots(options({ participants: [{ busy }] })))).toEqual(['09:00', '11:00']);
  });

  it('needs everyone to be free', () => {
    const participants = [{ busy: [range('2026-06-01T09:00Z', '2026-06-01T09:30Z')] }, { busy: [range('2026-06-01T11:15Z', '2026-06-01T11:30Z')] }];
    expect(starts(findSlots(options({ participants })))).toEqual(['10:00']);
  });

  it('keeps the right buffer on each side', () => {
    const busy = [range('2026-06-01T10:00Z', '2026-06-01T10:30Z')];
    const slots = (extra: Partial<SlotOptions>) => starts(findSlots(options({ participants: [{ busy }], durationMinutes: 30, intervalMinutes: 30, ...extra })));
    expect(slots({})).toEqual(['09:00', '09:30', '10:30', '11:00', '11:30']);
    expect(slots({ bufferBeforeMinutes: 15 })).toEqual(['09:00', '09:30', '11:00', '11:30']);
    expect(slots({ bufferAfterMinutes: 15 })).toEqual(['09:00', '10:30', '11:00', '11:30']);
  });

  it('rounds start times in the requested zone', () => {
    // India is 5:30 ahead, so local full hours fall on UTC half hours.
    expect(starts(findSlots(options({ timezone: 'Asia/Kolkata' })))).toEqual(['09:30', '10:30']);
  });

  it('stops at the limit', () => {
    expect(findSlots(options({ intervalMinutes: 5, limit: 3 }))).toHaveLength(3);
  });
});

describe('workingRanges', () => {
  const everyDay = [1, 2, 3, 4, 5, 6, 7];
  it('keeps local hours across a clock change', () => {
    // Berlin moves from UTC+1 to UTC+2 on 29 March 2026.
    const hours = { timezone: 'Europe/Berlin', days: everyDay, start: '09:00', end: '17:00' };
    const days = workingRanges(hours, range('2026-03-28T00:00Z', '2026-03-30T00:00Z'));
    expect(starts(days)).toEqual(['08:00', '07:00']);
  });

  it('skips days off and supports hours past midnight', () => {
    const weekdays = workingRanges({ timezone: 'UTC', days: [1], start: '09:00', end: '17:00' }, range('2026-06-06T00:00Z', '2026-06-09T00:00Z'));
    expect(weekdays).toEqual([range('2026-06-08T09:00Z', '2026-06-08T17:00Z')]);
    const night = workingRanges({ timezone: 'UTC', days: [1], start: '22:00', end: '02:00' }, range('2026-06-08T00:00Z', '2026-06-10T00:00Z'));
    expect(night).toEqual([range('2026-06-08T22:00Z', '2026-06-09T02:00Z')]);
  });

  it('treats 24:00 as the end of the day, even when the day is short', () => {
    const [only] = workingRanges({ timezone: 'Europe/Berlin', days: [7], start: '00:00', end: '24:00' }, range('2026-03-28T00:00Z', '2026-03-31T00:00Z'));
    expect((only!.end - only!.start) / 3600_000).toBe(23);
  });
});

describe('range arithmetic', () => {
  it('agrees with a minute-by-minute check on random input', () => {
    let seed = 7;
    const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
    const some = () => Array.from({ length: random(6) }, () => { const start = random(50); return { start, end: start + random(12) }; });
    const has = (ranges: Range[], point: number) => ranges.some((r) => r.start <= point && point < r.end);
    for (let round = 0; round < 500; round++) {
      const a = some();
      const b = some();
      const merged = mergeRanges(a);
      const minus = subtractRanges(a, b);
      const both = intersectRanges(a, b);
      for (let point = 0; point < 65; point++) {
        expect(has(merged, point)).toBe(has(a, point));
        expect(has(minus, point)).toBe(has(a, point) && !has(b, point));
        expect(has(both, point)).toBe(has(a, point) && has(b, point));
      }
      for (let i = 1; i < merged.length; i++) expect(merged[i]!.start).toBeGreaterThan(merged[i - 1]!.end);
    }
  });

  it('never offers a slot that overlaps a meeting or leaves working hours', () => {
    let seed = 11;
    const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
    const window = range('2026-10-23T00:00Z', '2026-10-28T00:00Z'); // includes a clock change
    for (let round = 0; round < 100; round++) {
      const busy = Array.from({ length: random(12) }, () => { const start = window.start + random(7200) * 60_000; return { start, end: start + random(180) * 60_000 }; });
      const workingHours = { timezone: 'Europe/Berlin', days: [1, 2, 3, 4, 5, 6, 7], start: '09:00', end: '17:00' };
      for (const slot of findSlots(options({ range: window, participants: [{ busy, workingHours }], durationMinutes: 45, intervalMinutes: 15, limit: 1000 }))) {
        expect(busy.some((meeting) => meeting.end > meeting.start && meeting.start < slot.end && meeting.end > slot.start)).toBe(false);
        const start = DateTime.fromMillis(slot.start, { zone: 'Europe/Berlin' });
        const end = DateTime.fromMillis(slot.end, { zone: 'Europe/Berlin' });
        expect(start.hour).toBeGreaterThanOrEqual(9);
        expect(end.hour * 60 + end.minute).toBeLessThanOrEqual(17 * 60);
      }
    }
  });
});
