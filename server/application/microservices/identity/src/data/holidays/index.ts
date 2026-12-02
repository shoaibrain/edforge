/**
 * Holiday Data Loader — Ed-Fi CalendarEvent seed data by locale
 *
 * Provides locale-specific public holiday data for calendar generation.
 * Each holiday maps to Ed-Fi CalendarDate with eventType = 'holiday'.
 *
 * SEED-01: Nepal locale data is derived directly from the canonical
 * `HOLIDAY_SEEDS` registry in `@aibrains/shared-types` (BS 2083 confirmed +
 * BS 2084 provisional) so `GET /schools/:schoolId/holidays` and
 * `GET /holiday-seeds` share a single source of truth and never disagree on
 * festival dates.
 */

import {
  HOLIDAY_SEEDS,
  expandHolidaySeedToLocaleHolidays,
  type HolidaySeedProvenance,
} from '@aibrains/shared-types';

export interface LocaleHoliday {
  date: string;                    // YYYY-MM-DD (Gregorian ISO)
  name: string;                    // Human-readable holiday name
  eventType: string;               // Ed-Fi CalendarEventDescriptor — always 'holiday' for public holidays
  source?: HolidaySeedProvenance;  // Seed provenance (provisional vs confirmed)
}

function buildNepalLocaleHolidays(): LocaleHoliday[] {
  const seeds = [
    HOLIDAY_SEEDS['PABSON:NPL:2083'],
    HOLIDAY_SEEDS['PABSON:NPL:2084'],
  ].filter(Boolean);

  const byDate = new Map<string, LocaleHoliday>();
  for (const seed of seeds) {
    for (const entry of expandHolidaySeedToLocaleHolidays(seed)) {
      byDate.set(entry.date, {
        date: entry.date,
        name: entry.name,
        eventType: entry.eventType,
        source: entry.source,
      });
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const npHolidays: LocaleHoliday[] = buildNepalLocaleHolidays();

/**
 * Registry of available holiday data by locale code.
 * Add new locales here as data files are created.
 */
const LOCALE_HOLIDAY_MAP: Record<string, LocaleHoliday[]> = {
  'np': npHolidays,
  'NP': npHolidays,
  'ne-NP': npHolidays,
};

/**
 * Get holidays for a locale, filtered to a date range.
 *
 * @param locale - Locale code (e.g., 'np', 'NP', 'ne-NP', 'en-US')
 * @param startDate - Range start (inclusive), YYYY-MM-DD
 * @param endDate - Range end (inclusive), YYYY-MM-DD
 * @returns Holidays within the date range, empty array if locale has no data
 */
export function getHolidaysForLocale(
  locale: string,
  startDate: string,
  endDate: string,
): LocaleHoliday[] {
  const holidays = LOCALE_HOLIDAY_MAP[locale] || LOCALE_HOLIDAY_MAP[locale.split('-').pop() || ''];
  if (!holidays) return [];

  return holidays.filter(h => h.date >= startDate && h.date <= endDate);
}

/**
 * Check if a locale has holiday data available.
 */
export function hasHolidayData(locale: string): boolean {
  return !!(LOCALE_HOLIDAY_MAP[locale] || LOCALE_HOLIDAY_MAP[locale.split('-').pop() || '']);
}

/**
 * Get all supported locale codes.
 */
export function getSupportedHolidayLocales(): string[] {
  return [...new Set(Object.keys(LOCALE_HOLIDAY_MAP))];
}
