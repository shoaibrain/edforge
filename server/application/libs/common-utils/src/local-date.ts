/**
 * The calendar day (`YYYY-MM-DD`) that `now` falls on in `timeZone`; the UTC
 * day when the zone is absent or unknown. Between 00:00 and 05:45 in
 * Kathmandu the UTC day is still yesterday.
 */
export function localIsoDate(timeZone: string | null | undefined, now: Date = new Date()): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
      const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
      const [year, month, day] = [part('year'), part('month'), part('day')];
      if (year && month && day) return `${year}-${month}-${day}`;
    } catch {
      // RangeError: not an IANA zone this runtime knows.
    }
  }
  return now.toISOString().slice(0, 10);
}

/** Milliseconds `timeZone`'s wall clock is ahead of UTC at `at`. */
function zoneOffsetMs(timeZone: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(at));
  const n = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(at / 1000) * 1000;
}

/**
 * The instant (ISO, UTC) that the day `date` (`YYYY-MM-DD`) begins in
 * `timeZone`: 2026-12-01 in Kathmandu begins at 2026-11-30T18:15:00.000Z.
 * UTC midnight when the zone is absent or unknown.
 */
export function zonedMidnightUtc(date: string, timeZone: string | null | undefined): string {
  const utcMidnight = Date.parse(`${date}T00:00:00.000Z`);
  if (timeZone) {
    try {
      const guess = utcMidnight - zoneOffsetMs(timeZone, utcMidnight);
      return new Date(utcMidnight - zoneOffsetMs(timeZone, guess)).toISOString();
    } catch {
      // RangeError: not an IANA zone this runtime knows.
    }
  }
  return new Date(utcMidnight).toISOString();
}

const END_OF_UTC_DAY = /^(\d{4}-\d{2}-\d{2})T23:59:59(\.\d{1,3})?Z$/;

/**
 * Clients send a chosen last day as the end of that day in UTC. It is stored as
 * the last instant of that day in `timeZone`; any other instant is kept.
 */
export function accessEndInstant(value: string, timeZone: string | null | undefined): string {
  const day = END_OF_UTC_DAY.exec(value)?.[1];
  if (!day) return value;
  const next = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
  return new Date(Date.parse(zonedMidnightUtc(next, timeZone)) - 1).toISOString();
}
