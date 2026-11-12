/**
 * The calendar day (`YYYY-MM-DD`) that `now` falls on in `timeZone`.
 *
 * Ledger dates and statement periods are compared as plain date strings, so
 * they must name the school's own day. A Kathmandu (UTC+05:45) payment taken
 * at 00:30 local time is still the previous day in UTC.
 *
 * An absent or unknown zone falls back to the UTC day, which is what every
 * ledger date was before tenant timezones were honoured.
 */
export function localIsoDate(timeZone: string | null | undefined, now: Date = new Date()): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now);
      const part = (type: Intl.DateTimeFormatPartTypes) =>
        parts.find((p) => p.type === type)?.value;
      const year = part('year');
      const month = part('month');
      const day = part('day');
      if (year && month && day) {
        return `${year}-${month}-${day}`;
      }
    } catch {
      // RangeError: not an IANA zone this runtime knows.
    }
  }
  return now.toISOString().slice(0, 10);
}

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || timeZone.length === 0) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}
