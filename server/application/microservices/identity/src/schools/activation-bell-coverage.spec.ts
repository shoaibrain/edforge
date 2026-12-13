import { inEffectOn, uncoveredGrades, type CoverageBell } from './bell-resolution';

const block = (days?: string[]) => ({ classPeriodName: 'P', startTime: '10:00', endTime: '10:45', periodType: 'instructional', ...(days && { dayOfWeek: days }) });
const bell = (extra: Partial<CoverageBell> = {}): CoverageBell =>
  ({ dayType: 'regular', isActive: true, effectiveDate: '2026-04-14', classPeriods: [block(), block()], ...extra } as CoverageBell);
const SUN_FRI = [0, 1, 2, 3, 4, 5];
const GRADES = ['NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];
const MORNING = bell({ gradeLevels: ['4', '5', '6', '7', '8', '9', '10'] });
const DAY = bell({ gradeLevels: ['NUR', 'LKG', 'UKG', '1', '2', '3'] });
const live = inEffectOn('2026-12-13');

describe('bell coverage: every grade has a bell on every school day', () => {
  it('a school-wide bell covers every grade', () => {
    expect(uncoveredGrades([bell()], GRADES, SUN_FRI, live)).toEqual([]);
  });

  it('a school run only on morning and day shifts is covered with no school-wide bell', () => {
    expect(uncoveredGrades([MORNING, DAY], GRADES, SUN_FRI, live)).toEqual([]);
  });

  it('grades with no shift and no school-wide bell are reported', () => {
    expect(uncoveredGrades([MORNING], GRADES, SUN_FRI, live)).toEqual(['NUR', 'LKG', 'UKG', '1', '2', '3']);
  });

  it('overlapping shifts for the same grade still cover it', () => {
    expect(uncoveredGrades([MORNING, bell({ gradeLevels: ['4', '5'] }), DAY], GRADES, SUN_FRI, live)).toEqual([]);
  });

  it('a bell that runs no block on a school day leaves that day uncovered', () => {
    const weekdaysOnly = bell({ classPeriods: [block(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'])] as never });
    expect(uncoveredGrades([weekdaysOnly], ['1'], SUN_FRI, live)).toEqual(['1']);
  });

  it('deactivated and ended bells do not count; a school with no grades needs a school-wide bell', () => {
    expect(uncoveredGrades([bell({ isActive: false })], ['1'], SUN_FRI, live)).toEqual(['1']);
    expect(uncoveredGrades([bell({ endDate: '2026-12-12' })], ['1'], SUN_FRI, live)).toEqual(['1']);
    expect(uncoveredGrades([MORNING], [], SUN_FRI, live)).toEqual(['*']);
    expect(uncoveredGrades([bell({ effectiveDate: '2027-01-05' })], ['1'], SUN_FRI, live)).toEqual(['1']);
  });
});
