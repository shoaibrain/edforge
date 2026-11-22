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
