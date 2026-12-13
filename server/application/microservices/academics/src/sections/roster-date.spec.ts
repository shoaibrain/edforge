import { isCalendarDate } from './sections.controller';

describe('isCalendarDate (validation F-06)', () => {
  it('accepts real dates, including a leap day', () => {
    expect(['2026-12-11', '2028-02-29', '2026-01-31'].map(isCalendarDate)).toEqual([true, true, true]);
  });

  it('refuses impossible and malformed dates', () => {
    expect(['2026-02-30', '2027-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-1-01', 'today'].map(isCalendarDate))
      .toEqual([false, false, false, false, false, false, false]);
  });
});
