import {
  KNOWN_GAPS,
  bellBlocks,
  classPeriodBodies,
  dayShift,
  gradesWithoutOwnBell,
  mappingIssues,
  openGaps,
  p95,
  periodsPerTeacher,
  pilotDayShift,
  snapshotDiff,
  teacherFor,
  timetableIssues,
  todayIn,
  weekdayNumber,
  workingDayShift,
  type Snapshot,
} from './lib/scheduling-calendar-model';

describe('the modelled day', () => {
  it('builds the pilot day shift: 7 × 40 from 12:15, Tiffin after period 4, Tiffin care last', () => {
    const day = pilotDayShift('SCE-T');
    expect(day.filter((b) => b.kind === 'class')).toHaveLength(7);
    expect(day[0]).toEqual({ name: 'SCE-T Period 1', kind: 'class', start: '12:15', end: '12:55' });
    expect(day[4]).toEqual({ name: 'Tiffin', kind: 'break', start: '14:55', end: '15:15' });
    expect(day[day.length - 1]).toMatchObject({ name: 'Tiffin care', kind: 'other' });
  });

  it('fits the working day inside the school hours at the school period length', () => {
    const day = workingDayShift('SCE-T', { startTime: '10:00', endTime: '16:00', periodDuration: 45, schoolDays: [0, 1, 2, 3, 4, 5] });
    expect(day.filter((b) => b.kind === 'class')).toHaveLength(7);
    expect(day[day.length - 1].end <= '16:00').toBe(true);
    const short = workingDayShift('SCE-T', { startTime: '10:00', endTime: '13:00', periodDuration: 45, schoolDays: [1] });
    expect(short.filter((b) => b.kind === 'class').length).toBe(3);
  });

  it('numbers blocks the way each writer does', () => {
    const day = dayShift({ label: 'X', start: '10:00', periods: 3, length: 45, breakAfter: 2, breakLength: 15, breakName: 'Tiffin' });
    expect(bellBlocks(day, 'frontend').map((b) => b.periodNumber)).toEqual([0, 1, 2, 3]);
    expect(bellBlocks(day, 'preset').map((b) => b.periodNumber)).toEqual([1, 2, 3, 4]);
    expect(bellBlocks(day, { offset: 11 }).map((b) => b.periodNumber)).toEqual([11, 12, 13, 14]);
    expect(bellBlocks(day, 'frontend')[2]).toMatchObject({ classPeriodName: 'Tiffin', periodType: 'recess', isAcademic: false });
  });

  it('puts explicit ids on class blocks only, and class periods in their own set', () => {
    const day = dayShift({ label: 'X', start: '10:00', periods: 2, length: 45, breakAfter: 1, breakLength: 15, breakName: 'Tiffin' });
    const ids = new Map([['X Period 1', 'a'], ['X Period 2', 'b'], ['Tiffin', 'z']]);
    expect(bellBlocks(day, 'frontend', ids).map((b) => (b as { classPeriodId?: string }).classPeriodId)).toEqual(['a', undefined, 'b']);
    expect(classPeriodBodies(day, 'X Day', 11).map((p) => [p.classPeriodName, p.sortOrder, p.periodSet])).toEqual([['X Period 1', 11, 'X Day'], ['X Period 2', 12, 'X Day']]);
  });
});

describe('mappingIssues (D1)', () => {
  const cps = [
    { periodId: 'p1', classPeriodName: 'Period 1' },
    { periodId: 'p2', classPeriodName: 'Period 2' },
  ];
  const block = (name: string, classPeriodId: string | null, isAcademic = true) => ({ name, classPeriodId, isAcademic, startTime: '10:00', endTime: '10:45', periodType: isAcademic ? 'instructional' : 'recess' });

  it('accepts a bell whose blocks resolve to their own class periods', () => {
    expect(mappingIssues([block('Period 1', 'p1'), block('Tiffin', null, false), block('Period 2', 'p2')], cps)).toEqual([]);
  });

  it('reports the off-by-one the test school showed', () => {
    expect(mappingIssues([block('Period 1', 'p2'), block('Period 2', null)], cps)).toEqual([
      'block 1 maps to another period\'s class period',
      'block 2 has no class period though one has its name',
    ]);
  });

  it('reports a break that took a class number, and a shared class period', () => {
    expect(mappingIssues([block('Recess', 'p1', false), block('Period 1', 'p1'), block('Other', 'p1')], cps)).toEqual([
      'block 1 is a break and took a class period',
      'block 3 shares a class period with block 2',
    ]);
  });
});

describe('timetableIssues', () => {
  const run = new Set(['s1', 's2']);
  const cells = [
    { sectionId: 's1', classPeriodId: 'c1', start: '10:00', end: '10:45' },
    { sectionId: 's2', classPeriodId: 'c2', start: '10:45', end: '11:30' },
  ];
  it('passes when each class appears once at its time, ignoring other sections', () => {
    expect(timetableIssues([
      { sectionId: 's1', classPeriodId: 'c1', startTime: '10:00', endTime: '10:45' },
      { sectionId: 's2', classPeriodId: 'c2', startTime: '10:45', endTime: '11:30' },
      { sectionId: 'other', classPeriodId: 'c9', startTime: '12:00', endTime: '12:45' },
    ], cells, run)).toEqual([]);
  });
  it('names a missing class, a wrong time and a duplicate', () => {
    expect(timetableIssues([
      { sectionId: 's2', classPeriodId: 'c2', startTime: '10:00', endTime: '10:45' },
    ], cells, run)).toEqual(['missing 10:00', 'at 10:00 not 10:45']);
    expect(timetableIssues([
      { sectionId: 's1', classPeriodId: 'c1', startTime: '10:00', endTime: '10:45' },
      { sectionId: 's1', classPeriodId: 'c1', startTime: '10:00', endTime: '10:45' },
    ], cells.slice(0, 1), run)).toEqual(['twice 10:00']);
  });
});

describe('the modelled week', () => {
  it('never puts a teacher in two classes in one period, and loads each 4–7 a day', () => {
    for (let p = 0; p < 7; p++) expect(new Set([0, 1, 2].map((k) => teacherFor(k, p, 4))).size).toBe(3);
    expect(periodsPerTeacher(3, 7, 4).every((n) => n >= 4 && n <= 7)).toBe(true);
  });
});

describe('helpers', () => {
  it('p95 of 20 samples is the 19th', () => {
    expect(p95(Array.from({ length: 20 }, (_, i) => i + 1))).toBe(19);
    expect(p95([])).toBe(0);
  });
  it('reads today in the school time zone and weekdays from 0 = Sunday', () => {
    expect(todayIn('Asia/Kathmandu', new Date('2026-12-10T20:00:00Z'))).toBe('2026-12-11');
    expect(weekdayNumber('2026-12-13')).toBe(0);
  });
  it('compares snapshots without printing ids', () => {
    const s: Snapshot = { bellSets: 5, defaultBell: 'a', classPeriods: 2, sections: 33, courses: 10, calendarBlocks: 12, bellEnds: 'a:open' };
    expect(snapshotDiff(s, s)).toEqual([]);
    expect(snapshotDiff(s, { ...s, bellSets: 6, defaultBell: 'b' })).toEqual(['bellSets 5 → 6', 'the default bell changed']);
  });
  it('opens every known gap unless strict', () => {
    expect([...openGaps({})].sort()).toEqual(Object.keys(KNOWN_GAPS).sort());
    expect(openGaps({ SCHED_E2E_STRICT: '1' }).size).toBe(0);
  });
});

describe('grades the run may use', () => {
  const today = '2026-12-17';
  const shift = (gradeLevels: string[], extra: Record<string, unknown> = {}) => ({ dayType: 'regular', gradeLevels, ...extra });

  it('leaves out grades a running regular shift already times', () => {
    expect(gradesWithoutOwnBell(['1', '2', '3', '4'], [shift(['1', '2']), shift(['3'])], today)).toEqual(['4']);
  });

  it('keeps grades whose shift is off, ended, not yet started, or not a regular day', () => {
    const bells = [
      shift(['1'], { isActive: false }),
      shift(['2'], { endDate: '2026-12-16' }),
      shift(['3'], { effectiveDate: '2026-12-18' }),
      shift(['4'], { dayType: 'testing' }),
      { dayType: 'regular' },
    ];
    expect(gradesWithoutOwnBell(['1', '2', '3', '4'], bells, today)).toEqual(['1', '2', '3', '4']);
  });

  it('matches grade labels the way the server does', () => {
    expect(gradesWithoutOwnBell(['Grade 1', '2'], [shift(['1'])], today)).toEqual(['2']);
  });
});
