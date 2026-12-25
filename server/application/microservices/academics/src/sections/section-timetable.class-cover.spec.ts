/** #2696 — a substitute named for one period of one day. */
import { sectionTimetableRangeQuerySchema } from '@aibrains/shared-types';
import { buildTimetablePeriods, coverFor, type TimetableInputs } from './section-timetable.service';
import type { CourseSection } from '../common/entities/course.entity';
import { parseLeaveCoverRows } from '../common/services/identity-client.service';

const DATE = '2026-12-07';
const section = {
  sectionId: 's1', courseId: 'c1', sectionName: '6 A', schoolId: 'sch',
  staff: [{ staffId: 'absent', classroomPosition: 'TeacherOfRecord' }],
  meetings: [{ dayOfWeek: 1, classPeriodId: 'p1' }, { dayOfWeek: 1, classPeriodId: 'p2' }],
} as unknown as CourseSection;

const rows = (extra: Record<string, unknown> = {}) => parseLeaveCoverRows([{
  staffId: 'absent', leaveId: 'l1', startDate: DATE, endDate: DATE, status: 'approved',
  classCover: [{ date: DATE, sectionId: 's1', classPeriodId: 'p2', substituteStaffId: 'two', substituteName: 'Two' }],
  ...extra,
}]);

const periods = (subject: TimetableInputs['subject'], leave = rows()) => buildTimetablePeriods({
  date: DATE, day: null, schoolWeek: [1], sections: [section], leave, subject,
});

describe('cover per period', () => {
  it('covers only the period named, and the others still need cover', () => {
    const [first, second] = periods({ school: true });
    expect(first).toMatchObject({ cover: null, coverNeeded: { absentStaffId: 'absent' } });
    expect(second).toMatchObject({ cover: { substituteStaffId: 'two', substituteName: 'Two' }, coverNeeded: null });
  });

  it('wins over the substitute of the whole leave for its period only', () => {
    const [first, second] = periods({ school: true }, rows({ substituteStaffId: 'whole' }));
    expect(first.cover?.substituteStaffId).toBe('whole');
    expect(second.cover?.substituteStaffId).toBe('two');
  });

  it('shows each substitute only the periods they cover', () => {
    const leave = rows({ substituteStaffId: 'whole' });
    expect(periods({ staffId: 'two' }, leave).map((p) => p.classPeriodId)).toEqual(['p2']);
    expect(periods({ staffId: 'whole' }, leave).map((p) => p.classPeriodId)).toEqual(['p1']);
    expect(periods({ staffId: 'absent' }, leave)).toHaveLength(2);
  });

  it('ignores an entry for another day', () => {
    expect(coverFor(section, DATE, rows({ classCover: [{ date: '2026-12-08', sectionId: 's1', classPeriodId: 'p1', substituteStaffId: 'two' }] }), 'p1')).toBeNull();
  });
});

describe('ranged timetable query', () => {
  const base = { schoolId: '22222222-2222-4222-8222-222222222222', view: 'timetable', from: DATE, to: DATE };
  const staffId = '33333333-3333-4333-8333-333333333333';
  it('takes exactly one of scope and staffId', () => {
    expect(sectionTimetableRangeQuerySchema.safeParse({ ...base, staffId }).success).toBe(true);
    expect(sectionTimetableRangeQuerySchema.safeParse({ ...base, scope: 'me' }).success).toBe(true);
    expect(sectionTimetableRangeQuerySchema.safeParse(base).success).toBe(false);
    expect(sectionTimetableRangeQuerySchema.safeParse({ ...base, scope: 'me', staffId }).success).toBe(false);
  });
});
