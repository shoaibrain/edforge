import { bsToGregorian } from '@aibrains/shared-types';
import { loadPilotFixture, shiftProfileForDate } from '@edforge/pilot-fixtures';
import { bsDayOf, bsDaysBetween, classificationOn, instructionalDayCount, nonInstructionalKind, type BsDay } from './bs-days';

describe('bsDaysBetween', () => {
  it('walks past 2083/06/31, which the fixtures package\'s own calendar rejects', () => {
    const days = bsDaysBetween('2083/06/30', '2083/07/02');
    expect(days.map((d) => d.bsDate)).toEqual(['2083/06/30', '2083/06/31', '2083/07/01', '2083/07/02']);
    expect(days.map((d) => d.adDate)).toEqual(['2026-10-16', '2026-10-17', '2026-10-18', '2026-10-19']);
    expect(days.map((d) => d.weekday)).toEqual(['fri', 'sat', 'sun', 'mon']);
  });

  it('gives the pilot year as real dates, first to last', () => {
    const { startBsDate, endBsDate } = loadPilotFixture('pabson-saraswati-bs-2083').academicStructure;
    const days = bsDaysBetween(startBsDate, endBsDate);
    expect([days[0].bsDate, days[days.length - 1].bsDate]).toEqual([startBsDate, endBsDate]);
    for (const { bsDate, adDate } of days) {
      const [year, month, day] = bsDate.split('/').map(Number);
      expect(bsToGregorian(year, month, day)).toBe(adDate);
    }
    expect(new Set(days.map((d) => d.adDate)).size).toBe(days.length);
  });
});

describe('nonInstructionalKind', () => {
  const fixture = {
    metadata: { schoolDays: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri'] },
    holidaysConsolidated: {
      blocks: [
        { category: 'public', startBsDate: '2083/07/01', endBsDate: '2083/07/09' },
        { category: 'school_specific', startBsDate: '2083/10/01', endBsDate: '2083/10/05' },
      ],
      singleDayHolidays: [{ bsDate: '2083/08/10' }],
    },
  } as never;
  const day = (bsDate: string, weekday: BsDay['weekday'] = 'mon'): BsDay => ({ bsDate, adDate: '', weekday });

  it.each([
    ['a day outside the school week, even inside a holiday', day('2083/07/02', 'sat'), 'weekend'],
    ['the first day of a holiday block', day('2083/07/01'), 'holiday'],
    ['the last day of a school\'s own break', day('2083/10/05'), 'vacation'],
    ['a single holiday', day('2083/08/10'), 'holiday'],
    ['an ordinary school day', day('2083/07/10'), null],
  ])('%s', (_label, on, kind) => {
    expect(nonInstructionalKind(fixture, on)).toBe(kind);
  });
});

describe('either side of 2083/07/01, where the two calendars part', () => {
  const fixture = {
    metadata: { schoolDays: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri'] },
    holidaysConsolidated: { blocks: [], singleDayHolidays: [{ bsDate: '2083/07/02' }] },
    calendar: { kartik: { events: [{ bsDate: '2083/07/03', eventType: 'exam_window' }] } },
  } as never;

  it.each([
    ['2083/06/30', '2026-10-16', 'fri', 'regular'],
    ['2083/06/31', '2026-10-17', 'sat', 'weekend'],
    ['2083/07/01', '2026-10-18', 'sun', 'regular'],
    ['2083/07/02', '2026-10-19', 'mon', 'holiday'],
    ['2083/07/03', '2026-10-20', 'tue', 'exam_day'],
  ])('%s is %s, a %s: %s', (bsDate, adDate, weekday, classification) => {
    expect(bsDayOf(bsDate)).toEqual({ bsDate, adDate, weekday });
    expect(classificationOn(fixture, bsDate)).toBe(classification);
  });

  it('counts the school days of a range that spans it, exam days included', () => {
    expect(instructionalDayCount(fixture, '2083/06/30', '2083/07/03')).toBe(3);
  });
});

describe('classificationOn', () => {
  it('agrees with the loader on every pilot day before the calendars part', () => {
    const fixture = loadPilotFixture('pabson-saraswati-bs-2083');
    const days = bsDaysBetween(fixture.academicStructure.startBsDate, '2083/06/30');
    const ours = days.map((d) => [d.bsDate, classificationOn(fixture, d.bsDate)]);
    expect(ours).toEqual(days.map((d) => [d.bsDate, shiftProfileForDate(fixture, d.bsDate).classification]));
    expect(new Set(ours.map(([, c]) => c))).toContain('vacation');
  });
});
