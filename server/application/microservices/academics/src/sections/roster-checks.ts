/**
 * ACAD-3.B01 (#1246.1) — a student joins one classroom of a course a year,
 * and never two classrooms that meet at the same day and period. Pure: the
 * enroll path and the eligible-students read share it.
 */
import { sectionMeetings, type SectionEnrollIssue } from '@aibrains/shared-types';
import type { CourseSection } from '../common/entities/course.entity';
import { sameSlot, type PeriodTimes } from './section-rules.service';

/** Two classrooms run at the same time of year: same year, and not two different terms. */
function sameTime(a: Pick<CourseSection, 'academicYearId' | 'termId'>, b: Pick<CourseSection, 'academicYearId' | 'termId'>): boolean {
  return a.academicYearId === b.academicYearId && !(a.termId && b.termId && a.termId !== b.termId);
}

const title = (s: CourseSection) => s.sectionName?.trim() || [s.courseName, s.sectionNumber].filter(Boolean).join(' ');

/** The first conflict between the target classroom and the student's other live classrooms. */
export function rosterConflict(
  target: CourseSection,
  others: readonly CourseSection[],
  schoolDays: readonly number[],
  times: PeriodTimes = new Map(),
): SectionEnrollIssue | undefined {
  const live = others.filter((s) => s.isActive !== false && s.sectionId !== target.sectionId && sameTime(s, target));
  const sameCourse = live.find((s) => !!target.courseId && s.courseId === target.courseId);
  if (sameCourse) {
    return {
      code: 'SECTION_COURSE_ALREADY_TAKEN',
      message: `The student is already in ${title(sameCourse)} for this course this year.`,
      meta: { sectionId: sameCourse.sectionId },
    };
  }
  const mine = sectionMeetings(target, schoolDays);
  if (mine.length === 0) return undefined;
  // The same period, or, across period sets, periods whose times overlap (#1627 student clash).
  for (const s of live) {
    const shared = sectionMeetings(s, schoolDays).find((m) => mine.some((t) => sameSlot(t, m, times)));
    if (shared) {
      return {
        code: 'SECTION_STUDENT_CLASH',
        message: `The student is in ${title(s)} at the same time.`,
        meta: { sectionId: s.sectionId, dayOfWeek: shared.dayOfWeek, classPeriodId: shared.classPeriodId },
      };
    }
  }
  return undefined;
}

/** Whether reading the meetings needs the school's days (a legacy single period means every school day). */
export function needsSchoolDays(sections: readonly CourseSection[]): boolean {
  return sections.some((s) => !s.meetings?.length && !!s.classPeriodId);
}
