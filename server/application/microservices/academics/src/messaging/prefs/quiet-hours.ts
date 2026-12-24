/** Minutes since local midnight in `timeZone` at `now`. */
function localMinutes(timeZone: string, now: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour')?.value);
  const m = Number(parts.find((p) => p.type === 'minute')?.value);
  return h * 60 + m;
}
const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * Whether `now` falls in the quiet window `[start, end)` in `timeZone`. A window
 * that crosses midnight (21:00 to 06:30) is handled; start equal to end is an
 * empty window, never quiet. A bad time zone is treated as not quiet, so a
 * broken setting cannot silence alerts forever.
 */
export function inQuietHours(quiet: { start: string; end: string } | null | undefined, timeZone: string | undefined, now: Date): boolean {
  if (!quiet || !timeZone) return false;
  let at: number;
  try {
    at = localMinutes(timeZone, now);
  } catch {
    return false;
  }
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return false;
  return start < end ? at >= start && at < end : at >= start || at < end;
}

/**
 * When the quiet window that `now` falls in ends, or undefined when `now` is
 * not quiet. Counted in whole minutes of the school's clock, so a held push
 * goes out at the first minute after the window.
 */
export function quietHoursEnd(quiet: { start: string; end: string } | null | undefined, timeZone: string | undefined, now: Date): Date | undefined {
  if (!inQuietHours(quiet, timeZone, now) || !quiet || !timeZone) return undefined;
  const wait = (minutesOf(quiet.end) - localMinutes(timeZone, now) + 1440) % 1440;
  const minuteStart = Math.floor(now.getTime() / 60_000) * 60_000;
  return new Date(minuteStart + wait * 60_000);
}
