import type { Guardian, Student } from '../common/entities/student.entity';

/** Statuses of a student who is no longer at the school. */
export const LEFT_STUDENT_STATUSES: ReadonlySet<string> = new Set(['withdrawn', 'graduated', 'transferred', 'inactive']);

export type FamilyStudent = Partial<Pick<Student, 'studentId' | 'portalUserId' | 'mergedIntoStudentId' | 'primarySchoolId'>>
  & { status?: string; guardians?: ReadonlyArray<Pick<Guardian, 'userId' | 'contactRestricted'>> };

/** Whether the student is still at the school (at `schoolId`, when given): not left, not merged into another record. */
export function studentIsCurrent(student: FamilyStudent, schoolId?: string): boolean {
  if ((student.status && LEFT_STUDENT_STATUSES.has(student.status)) || student.mergedIntoStudentId) return false;
  return !schoolId || !student.primarySchoolId || student.primarySchoolId === schoolId;
}

/** Whether this guardian may be messaged: linked to a login and without a custody or no-contact restriction. */
export function guardianMayReceive(g: Pick<Guardian, 'userId' | 'contactRestricted'>): g is Pick<Guardian, 'contactRestricted'> & { userId: string } {
  return !!g.userId && !g.contactRestricted;
}

/**
 * The one rule for who in a family may get a school message about a student:
 * only while the student is still at the school, each guardian linked to a
 * login and without a custody or no-contact restriction, and, with
 * `includeStudent`, the student when they have a portal login.
 */
export function familyRecipients(students: Iterable<FamilyStudent>, opts: { includeStudent?: boolean; schoolId?: string } = {}): string[] {
  const out = new Set<string>();
  for (const s of students) {
    if (!studentIsCurrent(s, opts.schoolId)) continue;
    for (const g of s.guardians ?? []) if (guardianMayReceive(g)) out.add(`guardian:${g.userId}`);
    if (opts.includeStudent && s.portalUserId && s.studentId) out.add(`student:${s.studentId}`);
  }
  return [...out].sort();
}

/** The guardian party keys alone for one student, by the same rule. */
export function guardianRecipients(student: FamilyStudent, schoolId?: string): string[] {
  return familyRecipients([student], { schoolId });
}
