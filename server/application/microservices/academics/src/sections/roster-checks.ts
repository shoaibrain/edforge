/**
 * ACAD-3.B01 (#1246.1) — a student joins one classroom of a course a year,
 * and never two classrooms that meet at the same day and period. Pure: the
 * enroll path and the eligible-students read share it.
 */
import { sectionMeetings, type SectionEnrollIssue } from '@aibrains/shared-types';
import type { CourseSection } from '../common/entities/course.entity';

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
  const mine = new Set(sectionMeetings(target, schoolDays).map((m) => `${m.dayOfWeek}|${m.classPeriodId}`));
  if (mine.size === 0) return undefined;
  for (const s of live) {
    const shared = sectionMeetings(s, schoolDays).find((m) => mine.has(`${m.dayOfWeek}|${m.classPeriodId}`));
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
