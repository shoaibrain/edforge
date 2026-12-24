import type { TimetablePeriodDto } from '@aibrains/shared-types';
import { freeForCover, occupiedIn, periodsOverlap, signInOf } from './cover-free';
import { parseStaffAttendanceDay } from '../common/services/identity-client.service';

const DATE = '2026-12-23';

function period(over: Partial<TimetablePeriodDto> & Pick<TimetablePeriodDto, 'sectionId' | 'classPeriodId'>): TimetablePeriodDto {
  return {
    order: 1, periodName: null, startTime: null, endTime: null, sectionName: over.sectionId, courseName: null, room: null,
    staff: [], cover: null, coverNeeded: null, attendanceTaken: null, ...over,
  };
}

describe('cover: who is free (#2392)', () => {
  const target = period({ sectionId: 'A', classPeriodId: 'p1', startTime: '09:00', endTime: '09:45', staff: [{ staffId: 'T1', role: 'primary' }] });
  const periods = [
    target,
    period({ sectionId: 'B', classPeriodId: 'p1', startTime: '09:00', endTime: '09:45', staff: [{ staffId: 'T2', role: 'primary' }] }),
    // Another period set whose times overlap the target.
    period({ sectionId: 'C', classPeriodId: 'q2', startTime: '09:30', endTime: '10:15', staff: [{ staffId: 'T3', role: 'co' }] }),
    period({ sectionId: 'D', classPeriodId: 'p3', startTime: '10:15', endTime: '11:00', staff: [{ staffId: 'T4', role: 'primary' }] }),
    // T5 covers T8 (on leave) at the same time: the substitute is busy, the absent teacher is not counted.
    period({ sectionId: 'E', classPeriodId: 'p1', startTime: '09:00', endTime: '09:45', staff: [{ staffId: 'T8', role: 'primary' }], cover: { substituteStaffId: 'T5', absentStaffId: 'T8' } }),
  ];
  const teachers = new Map<string, string | null>([
    ['T1', 'Asha'], ['T2', 'Bina'], ['T3', 'Chandra'], ['T4', 'Dipak'], ['T5', 'Esha'], ['T6', 'Gita'], ['T7', 'Hari'], ['T8', 'Indra'], ['T9', 'Jamuna'],
  ]);
  const leave = [
    { staffId: 'T1', startDate: DATE, endDate: DATE },
    { staffId: 'T8', startDate: '2026-12-20', endDate: '2026-12-24' },
    { staffId: 'T9', startDate: '2026-12-01', endDate: '2026-12-02' },
  ];

  it('lists signed-in teachers not teaching an overlapping period and not on leave, lightest day first', () => {
    const signIn = signInOf({ enabled: true, entries: [
      { staffId: 'T4', status: 'present' }, { staffId: 'T6', status: 'absent' }, { staffId: 'T7', status: 'late' },
      { staffId: 'T2', status: 'present' }, { staffId: 'T9', status: 'half_day' },
    ] });
    expect(freeForCover({ date: DATE, target, periods, leave, signIn, teachers })).toEqual([
      { staffId: 'T7', name: 'Hari', attendance: 'late', periodsToday: 0 },
      { staffId: 'T9', name: 'Jamuna', attendance: 'half_day', periodsToday: 0 },
      { staffId: 'T4', name: 'Dipak', attendance: 'present', periodsToday: 1 },
    ]);
  });

  it.each([
    ['not_kept', { enabled: false, entries: null }],
    ['not_marked', { enabled: true, entries: null }],
    ['unavailable', undefined],
  ] as const)('does not check sign-in when the source is %s', (source, read) => {
    const signIn = signInOf(read);
    expect(signIn.source).toBe(source);
    expect(freeForCover({ date: DATE, target, periods, leave, signIn, teachers }).map((f) => [f.staffId, f.attendance])).toEqual([
      ['T6', null], ['T7', null], ['T9', null], ['T4', null],
    ]);
  });

  it('compares periods by id, else by times', () => {
    expect(periodsOverlap({ classPeriodId: 'a', startTime: null, endTime: null }, { classPeriodId: 'a', startTime: null, endTime: null })).toBe(true);
    expect(periodsOverlap({ classPeriodId: 'a', startTime: '09:00', endTime: '09:45' }, { classPeriodId: 'b', startTime: '09:45', endTime: '10:30' })).toBe(false);
    expect(periodsOverlap({ classPeriodId: 'a', startTime: '09:00', endTime: '09:45' }, { classPeriodId: 'b', startTime: null, endTime: null })).toBe(false);
  });

  it('occupies the substitute and frees the absent teacher', () => {
    expect(occupiedIn({ staff: [{ staffId: 'X', role: 'primary' }, { staffId: 'Y', role: 'co' }], cover: { substituteStaffId: 'Z', absentStaffId: 'X' } })).toEqual(['Y', 'Z']);
  });

  it('reads identity\'s staff attendance range for the one date, tolerantly', () => {
    expect(parseStaffAttendanceDay({ enabled: true, days: [{ date: '2026-12-22', entries: [] }, { date: DATE, entries: [{ staffId: 'T1', status: 'present' }, { status: 'late' }] }] }, DATE))
      .toEqual({ enabled: true, entries: [{ staffId: 'T1', status: 'present' }] });
    expect(parseStaffAttendanceDay({ enabled: true, days: [] }, DATE)).toEqual({ enabled: true, entries: null });
    expect(parseStaffAttendanceDay(null, DATE)).toEqual({ enabled: false, entries: null });
  });
});
