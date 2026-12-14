import { recordedContextFor } from './recorded-context';
import type { ShiftDay } from '../common/services/identity-client.service';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const DATE = '2026-12-14'; // Monday (1)
const WEEK = [0, 1, 2, 3, 4, 5];

const bell = (id: string, name: string, periods: Array<[string, string, string, string]>) => ({
  bellScheduleId: id, name, dayType: 'regular', source: 'effective_default' as const,
  periods: periods.map(([classPeriodId, n, startTime, endTime], order) => ({ classPeriodId, name: n, startTime, endTime, order })),
});

const section = {
  primaryTeacherId: 'T-NEW', primaryTeacherName: 'New Teacher',
  staff: [{ staffId: 'T-NEW', classroomPosition: 'TeacherOfRecord' as const, beginDate: '2026-12-10' }],
  staffHistory: [{ staffId: 'T-OLD', classroomPosition: 'TeacherOfRecord' as const, beginDate: '2026-04-14', endDate: '2026-12-09' }],
  meetings: [{ dayOfWeek: 1, classPeriodId: P1 }, { dayOfWeek: 2, classPeriodId: P2 }],
};

describe('recordedContextFor (#1722)', () => {
  const day: ShiftDay = {
    isInstructionalDay: true,
    bell: bell('B-DAY', 'Day shift', [[P2, 'Period 2', '12:30', '13:15']]),
    gradeBells: [{ gradeLevels: ['5'], bell: bell('B-MORN', 'Morning shift', [[P1, 'Period 1', '05:45', '06:30']]) }],
  };

  it('records the teacher of record on the date, the day\'s period and the bell that times it', () => {
    expect(recordedContextFor(section, DATE, WEEK, day)).toEqual({
      teacherOfRecordId: 'T-NEW', teacherOfRecordName: 'New Teacher',
      classPeriods: [{ classPeriodId: P1, classPeriodName: 'Period 1', startTime: '05:45', endTime: '06:30' }],
      bellScheduleId: 'B-MORN', bellScheduleName: 'Morning shift',
    });
  });

  it('names the teacher who taught before a swap, through the lookup', () => {
    const ctx = recordedContextFor(section, '2026-12-07', WEEK, null, (id) => (id === 'T-OLD' ? 'Old Teacher' : undefined));
    expect(ctx).toMatchObject({ teacherOfRecordId: 'T-OLD', teacherOfRecordName: 'Old Teacher', classPeriods: [{ classPeriodId: P1 }] });
    expect(ctx).not.toHaveProperty('bellScheduleId');
  });

  it('falls back to the classroom\'s one class period without a timetable', () => {
    const ctx = recordedContextFor({ primaryTeacherId: 'T', classPeriodId: P2, periodName: 'Homeroom' }, DATE, null, null);
    expect(ctx).toEqual({ teacherOfRecordId: 'T', classPeriods: [{ classPeriodId: P2, classPeriodName: 'Homeroom' }] });
  });

  it('is undefined when nothing resolves', () => {
    expect(recordedContextFor({ primaryTeacherId: '' }, DATE, null, null)).toBeUndefined();
  });
});
