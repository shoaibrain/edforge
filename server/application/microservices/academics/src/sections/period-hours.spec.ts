import { periodFitsShiftBell, periodsOutsideGradeBell } from './period-hours';

const morning = { startTime: '05:45', endTime: '10:30', gradeLevels: ['4', '5'], isActive: true, classPeriods: [{ classPeriodId: 'p-m1' }] };
const day = { startTime: '11:45', endTime: '16:15', gradeLevels: ['1'], isActive: true };
const today = '2026-12-14';

describe('periodFitsShiftBell (#1038)', () => {
  it('accepts a period inside a live shift bell\'s own hours', () => {
    expect(periodFitsShiftBell({ startTime: '06:00', endTime: '06:45' }, [morning, day], today)).toBe(true);
    expect(periodFitsShiftBell({ startTime: '15:30', endTime: '16:15' }, [morning, day], today)).toBe(true);
  });

  it('accepts a period a shift bell block times, even past its stored hours', () => {
    expect(periodFitsShiftBell({ periodId: 'p-m1', startTime: '10:30', endTime: '11:00' }, [morning], today)).toBe(true);
  });

  it('refuses a period no live shift bell covers', () => {
    expect(periodFitsShiftBell({ startTime: '02:00', endTime: '02:45' }, [morning, day], today)).toBe(false);
  });

  it('ignores ended, inactive and school-wide bells', () => {
    const p = { startTime: '06:00', endTime: '06:45' };
    expect(periodFitsShiftBell(p, [{ ...morning, endDate: '2026-12-01' }], today)).toBe(false);
    expect(periodFitsShiftBell(p, [{ ...morning, isActive: false }], today)).toBe(false);
    expect(periodFitsShiftBell(p, [{ ...morning, gradeLevels: [] }], today)).toBe(false);
  });
});

describe('periodsOutsideGradeBell (#1763)', () => {
  const ids = (...a: string[]) => a.map((classPeriodId) => ({ classPeriodId }));
  const live = { isActive: true, dayType: 'regular', effectiveDate: '2026-01-01' };
  const morning = { ...live, bellScheduleName: 'Morning', gradeLevels: ['4', '5'], classPeriods: ids('m1') };
  const dayBell = { ...live, bellScheduleName: 'Day', gradeLevels: ['NUR', '1'], classPeriods: ids('d1') };

  it('flags the periods the own grade bell does not list, naming the bell', () => {
    expect(periodsOutsideGradeBell(['d1', 'm1'], ['4'], [morning, dayBell], today)).toEqual({ bellName: 'Morning', periodIds: ['d1'] });
  });

  it('passes a period the bell lists, a grade with no bell, and a bell that lists no periods', () => {
    expect(periodsOutsideGradeBell(['m1'], ['4'], [morning, dayBell], today)).toBeNull();
    expect(periodsOutsideGradeBell(['d1'], ['9'], [morning, dayBell], today)).toBeNull();
    expect(periodsOutsideGradeBell(['d1'], ['4'], [{ ...morning, classPeriods: [] }], today)).toBeNull();
  });

  it('ignores ended, future and inactive bells', () => {
    expect(periodsOutsideGradeBell(['d1'], ['4'], [{ ...morning, endDate: '2026-12-01' }], today)).toBeNull();
    expect(periodsOutsideGradeBell(['d1'], ['4'], [{ ...morning, effectiveDate: '2027-01-01' }], today)).toBeNull();
    expect(periodsOutsideGradeBell(['d1'], ['4'], [{ ...morning, isActive: false }], today)).toBeNull();
  });
});
