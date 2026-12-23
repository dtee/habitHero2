/** Shared helpers for provider adapters. */

/** Date as YYYY-MM-DD in the household timezone. */
export function localDateString(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Wall-clock time as HH:MM:SS in the household timezone. */
export function localTimeString(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

/**
 * Household earning window: same-day activity only, 07:00 through 23:00.
 * Work done between 23:00 and 07:00 is sleep time and earns no credit.
 */
export const EARN_WINDOW_START = '07:00:00';
/** Event timestamps at or after 23:00 are outside the earning window. */
export const EARN_WINDOW_ACTIVITY_END = '23:00:00';
/**
 * A sync run started at 23:00:00 (the scheduled last sync) is still inside the
 * window; allow the rest of that minute for scheduling/crawl latency.
 */
export const EARN_WINDOW_SYNC_END = '23:00:59';

/** True when an activity timestamp falls inside the same-day earning window. */
export function isEarningActivityTime(date: Date, timezone: string): boolean {
  const time = localTimeString(date, timezone);
  return time >= EARN_WINDOW_START && time < EARN_WINDOW_ACTIVITY_END;
}

/** True when a sync run's start time is inside the same-day earning window. */
export function isEarningSyncTime(date: Date, timezone: string): boolean {
  const time = localTimeString(date, timezone);
  return time >= EARN_WINDOW_START && time <= EARN_WINDOW_SYNC_END;
}

export function normalizeDateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? '').slice(0, 10);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
