import type { CourseSection } from '../common/entities/course.entity';
import { needsSchoolDays, rosterConflict } from './roster-checks';

const s = (o: Partial<CourseSection>) => ({
  sectionId: 'target', courseId: 'c1', academicYearId: 'y1', isActive: true, sectionNumber: 'A', courseName: 'Science', ...o,
}) as CourseSection;

describe('roster checks on enroll (ACAD-3.B01)', () => {
  const target = s({ meetings: [{ dayOfWeek: 1, classPeriodId: 'p1' }] });

  it('refuses a second classroom of the same course in the year', () => {
    expect(rosterConflict(target, [s({ sectionId: 'b' })], [])).toEqual(expect.objectContaining({
      code: 'SECTION_COURSE_ALREADY_TAKEN', meta: { sectionId: 'b' },
    }));
  });

  it('refuses a classroom of another course meeting at the same day and period, read from a legacy every-day period', () => {
    expect(rosterConflict(target, [s({ sectionId: 'm', courseId: 'c2', classPeriodId: 'p1' })], [0, 1, 2])).toEqual(expect.objectContaining({
      code: 'SECTION_STUDENT_CLASH', meta: { sectionId: 'm', dayOfWeek: 1, classPeriodId: 'p1' },
    }));
  });

  it('refuses overlapping times across period sets, and allows back-to-back ones (#1627)', () => {
    const times = new Map([['p1', { start: 540, end: 590 }], ['q1', { start: 580, end: 630 }], ['q2', { start: 590, end: 640 }]]);
    const other = (classPeriodId: string) => s({ sectionId: 'm', courseId: 'c2', meetings: [{ dayOfWeek: 1, classPeriodId }] });
    expect(rosterConflict(target, [other('q1')], [], times)).toEqual(expect.objectContaining({ code: 'SECTION_STUDENT_CLASH' }));
    expect(rosterConflict(target, [other('q2')], [], times)).toBeUndefined();
    expect(rosterConflict(target, [other('q1')], [])).toBeUndefined();
  });

  it('allows other periods, other terms, other years, ended classrooms and the classroom itself', () => {
    const others = [
      s({ sectionId: 'x', courseId: 'c2', meetings: [{ dayOfWeek: 1, classPeriodId: 'p2' }] }),
      s({ sectionId: 'y', termId: 't1' }),
      s({ sectionId: 'z', academicYearId: 'y0' }),
      s({ sectionId: 'w', isActive: false }),
      s({ sectionId: 'target' }),
    ];
    expect(rosterConflict({ ...target, termId: 't2' }, others, [1])).toBeUndefined();
  });

  it('a classroom with no timetable never clashes', () => {
    expect(rosterConflict(s({}), [s({ sectionId: 'm', courseId: 'c2', classPeriodId: 'p1' })], [1])).toBeUndefined();
  });

  it('needs the school days only for a legacy single period', () => {
    expect(needsSchoolDays([target])).toBe(false);
    expect(needsSchoolDays([target, s({ classPeriodId: 'p1' })])).toBe(true);
  });
});
