import { isGradeInList } from '@aibrains/shared-types';

export interface RosterMember {
  studentId: string;
  studentName?: string;
  studentNumber?: string;
  currentGradeLevel?: string;
}

/**
 * ACAD-3.B08 (#1246.9) — the classroom members whose grade is outside the
 * course's grades (2.B01 `isGradeInList`). The student's current grade is
 * used, or the grade stored when they joined if their record has none; a
 * member with no grade at all is outside too, as the 2.B02 enroll check
 * refuses them. Shared by the report and the ACAD-10.B02 reconciliation.
 */
export function membersOutsideCourse(
  members: RosterMember[],
  studentOf: (studentId: string) => { currentGradeLevel?: string; studentNumber?: string } | undefined,
  courseGrades: string[],
): Array<{ studentId: string; studentName?: string; studentNumber?: string; gradeLevel?: string }> {
  return members.map((m) => {
    const st = studentOf(m.studentId);
    return { studentId: m.studentId, studentName: m.studentName, studentNumber: st?.studentNumber ?? m.studentNumber, gradeLevel: st?.currentGradeLevel ?? m.currentGradeLevel };
  }).filter((m) => !m.gradeLevel || !isGradeInList(m.gradeLevel, courseGrades));
}
