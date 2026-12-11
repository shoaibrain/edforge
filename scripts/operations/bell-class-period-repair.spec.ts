import { assertTaggedForApply, needsWrite, planRepair } from './bell-class-period-repair';

const cps = [
  { periodId: 'p1', classPeriodName: 'Period 1', sortOrder: 0, startTime: '10:00', endTime: '10:45' },
  { periodId: 'p2', classPeriodName: 'Period 2', sortOrder: 1, startTime: '10:45', endTime: '11:30' },
];
const block = (name: string, startTime: string, endTime: string, extra: Record<string, unknown> = {}) => ({
  classPeriodName: name, periodNumber: 1, periodType: 'instructional', startTime, endTime, durationMinutes: 45, isAcademic: true, ...extra,
});

describe('planRepair (#1638 B1)', () => {
  it('pins the test school\'s preset bell to the class periods of the same name', () => {
    const [plan] = planRepair([{
      bellScheduleId: 'b', bellScheduleName: 'Preset',
      classPeriods: [block('Period 1', '10:00', '10:45'), block('Recess', '10:45', '11:00', { periodType: 'recess', isAcademic: false }), block('Period 2', '11:00', '11:45'), block('Period 3', '11:45', '12:30')],
    }], cps);
    expect(plan.blocks.map((b) => b.classPeriodId)).toEqual(['p1', undefined, 'p2', undefined]);
    expect(plan).toMatchObject({ gained: 2, changed: 0, dropped: 0, unmatched: 1 });
    expect(needsWrite(plan)).toBe(true);
  });

  it('leaves an already-pinned set alone', () => {
    const [plan] = planRepair([{ bellScheduleId: 'b', bellScheduleName: 'x', classPeriods: [block('Anything', '10:00', '10:45', { classPeriodId: 'p2' })] }], cps);
    expect(needsWrite(plan)).toBe(false);
  });

  it('drops an id whose class period is gone and resolves the block again', () => {
    const [plan] = planRepair([{ bellScheduleId: 'b', bellScheduleName: 'x', classPeriods: [block('Period 1', '10:00', '10:45', { classPeriodId: 'gone' })] }], cps);
    expect(plan).toMatchObject({ changed: 1 });
    expect(plan.blocks[0].classPeriodId).toBe('p1');
  });
});

describe('assertTaggedForApply', () => {
  it('lets only an internal-dev tagged tenant be written; untagged, production and other tags are refused', () => {
    expect(() => assertTaggedForApply({ tenantTag: 'internal-dev' })).not.toThrow();
    expect(() => assertTaggedForApply({ tenantTag: 'internal-dev-rehearsal' })).not.toThrow();
    expect(() => assertTaggedForApply({})).toThrow(/untagged/);
    expect(() => assertTaggedForApply({ tenantTag: 'production' })).toThrow(/Refusing --apply/);
    expect(() => assertTaggedForApply({ tenantTag: 'pilot' })).toThrow(/Refusing --apply/);
    expect(() => assertTaggedForApply(undefined)).toThrow(/Refusing --apply/);
  });
});
