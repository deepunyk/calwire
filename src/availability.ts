import { DateTime } from 'luxon';

/** A half-open range of epoch milliseconds: [start, end). */
export type Range = { start: number; end: number };
export type WorkingHours = { timezone: string; days: number[]; start: string; end: string };

const MINUTE = 60_000;

export function mergeRanges(ranges: Range[]): Range[] {
  const merged: Range[] = [];
  for (const range of ranges.filter((r) => r.end > r.start).sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

export function subtractRanges(from: Range[], busy: Range[]): Range[] {
  const blocked = mergeRanges(busy);
  return mergeRanges(from).flatMap((range) => {
    const free: Range[] = [];
    let cursor = range.start;
    for (const block of blocked) {
      if (block.end <= cursor) continue;
      if (block.start >= range.end) break;
      if (block.start > cursor) free.push({ start: cursor, end: block.start });
      cursor = block.end;
    }
    if (cursor < range.end) free.push({ start: cursor, end: range.end });
    return free;
  });
}

export function intersectRanges(a: Range[], b: Range[]): Range[] {
  const left = mergeRanges(a);
  const right = mergeRanges(b);
  const shared: Range[] = [];
  for (let i = 0, j = 0; i < left.length && j < right.length; ) {
    const start = Math.max(left[i]!.start, right[j]!.start);
    const end = Math.min(left[i]!.end, right[j]!.end);
    if (start < end) shared.push({ start, end });
    if (left[i]!.end < right[j]!.end) i++;
    else j++;
  }
  return shared;
}

/** Working hours as instants. Each day is resolved in its own zone, so 09:00 stays 09:00 across clock changes. */
export function workingRanges(hours: WorkingHours, within: Range): Range[] {
  const ranges: Range[] = [];
  const at = (day: DateTime, time: string) => {
    const [hour, minute] = time.split(':').map(Number) as [number, number];
    return (hour === 24 ? day.plus({ days: 1 }).startOf('day') : day.set({ hour, minute, second: 0, millisecond: 0 })).toMillis();
  };
  let day = DateTime.fromMillis(within.start, { zone: hours.timezone }).startOf('day').minus({ days: 1 });
  for (; day.toMillis() < within.end; day = day.plus({ days: 1 })) {
    if (!hours.days.includes(day.weekday)) continue;
    const overnight = hours.end <= hours.start;
    ranges.push({ start: at(day, hours.start), end: at(overnight ? day.plus({ days: 1 }) : day, hours.end) });
  }
  return intersectRanges(ranges, [within]);
}

export type SlotOptions = {
  range: Range;
  participants: { busy: Range[]; workingHours?: WorkingHours | undefined }[];
  durationMinutes: number;
  intervalMinutes: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  /** Slots start on round times in this zone: with a 60 minute interval in Asia/Kolkata, on the local hour. */
  timezone: string;
  limit: number;
};

export function findSlots(options: SlotOptions): Range[] {
  const before = options.bufferBeforeMinutes * MINUTE;
  const after = options.bufferAfterMinutes * MINUTE;
  const duration = options.durationMinutes * MINUTE;
  const interval = options.intervalMinutes * MINUTE;

  let free = [options.range];
  for (const { busy, workingHours } of options.participants) {
    if (workingHours) free = intersectRanges(free, workingRanges(workingHours, options.range));
    // Buffers must be clear of meetings but may fall outside working hours, so they widen the meetings.
    free = subtractRanges(free, busy.map(({ start, end }) => ({ start: start - after, end: end + before })));
  }

  const slots: Range[] = [];
  for (const range of free) {
    let start = alignUp(range.start, interval, options.timezone);
    while (start + duration <= range.end) {
      slots.push({ start, end: start + duration });
      if (slots.length >= options.limit) return slots;
      start = alignUp(start + interval, interval, options.timezone);
    }
  }
  return slots;
}

function alignUp(time: number, interval: number, timezone: string): number {
  const offset = DateTime.fromMillis(time, { zone: timezone }).offset * MINUTE;
  return Math.ceil((time + offset) / interval) * interval - offset;
}
