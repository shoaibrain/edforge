import { localIsoDate } from '@app/common-utils';

const DAY_MS = 24 * 60 * 60 * 1000;
const dayMs = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);

/** Whole calendar days from `from` to `to` (ISO dates or timestamps; the date part is used). */
export function daysBetween(from: string, to: string): number {
  return Math.round((dayMs(to) - dayMs(from)) / DAY_MS);
}

/** The ISO date `days` calendar days after `iso`. */
export function addDays(iso: string, days: number): string {
  return new Date(dayMs(iso) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The school's day of a stored value. A day entered by hand (`YYYY-MM-DD`) is
 * already one: read as an instant it is UTC midnight, the evening before in the
 * Americas. A recorded instant is read on the school's clock.
 */
export function schoolDayOfStored(value: string, timeZone: string | null | undefined): string {
  if (value.length === 10) return value;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? value.slice(0, 10) : localIsoDate(timeZone, at);
}
