/**
 * Bikram Sambat converter regression spec.
 *
 * BS 2082 and 2083 are pinned to the Nepal Panchanga Nirnayak Bikas Samiti
 * calendars (cross-checked against three independent open datasets). An
 * earlier table gave 2083 366 days and 2082 the wrong month split, which put
 * every date from Kartik 2083 onward a day out (#752 CAL-1).
 */

import {
  bsToGregorian,
  gregorianToBs,
  getBsMonthDays,
  getBsYearDays,
  isBsYearSupported,
} from '../bikram-sambat';

const MONTHS = ['Baisakh', 'Jeth', 'Asar', 'Saun', 'Bhadau', 'Asoj', 'Kartik', 'Mangsir', 'Pus', 'Magh', 'Fagun', 'Chait'];
const OFFICIAL: Record<number, number[]> = {
  2082: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  2083: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
};

describe.each(Object.entries(OFFICIAL))('BS %s month-day counts', (year, days) => {
  it.each(days.map((d, i) => [i + 1, d, MONTHS[i]] as const))(
    'month %i has %i days (%s)',
    (month, expected) => {
      expect(getBsMonthDays(Number(year), month)).toBe(expected);
    },
  );

  it('has 365 days', () => {
    expect(getBsYearDays(Number(year))).toBe(365);
  });

  it('is supported', () => {
    expect(isBsYearSupported(Number(year))).toBe(true);
  });
});

describe('BS ↔ AD anchor dates', () => {
  const ANCHORS: ReadonlyArray<readonly [number, number, number, string]> = [
    [2082, 1, 1, '2025-04-14'],
    [2082, 4, 1, '2025-07-17'],
    [2083, 1, 1, '2026-04-14'],
    [2083, 7, 1, '2026-10-18'],
    [2083, 8, 1, '2026-11-17'],
    [2083, 8, 18, '2026-12-04'],
    [2083, 12, 30, '2027-04-13'],
    [2084, 1, 1, '2027-04-14'],
  ];

  it.each(ANCHORS)('BS %i/%i/%i = %s', (y, m, d, ad) => {
    expect(bsToGregorian(y, m, d)).toBe(ad);
    expect(gregorianToBs(ad)).toEqual({ year: y, month: m, day: d });
  });

  it('Mangsir 2083 ends on day 29', () => {
    expect(() => bsToGregorian(2083, 8, 30)).toThrow(/Invalid BS date/);
  });
});
