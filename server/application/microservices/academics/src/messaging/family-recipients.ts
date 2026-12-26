import type { Guardian, Student } from '../common/entities/student.entity';
import { readingGuardians, userRecordBlocked } from '../common/record-access';

/** Statuses of a student who is no longer at the school. */
export const LEFT_STUDENT_STATUSES: ReadonlySet<string> = new Set(['withdrawn', 'graduated', 'transferred', 'inactive']);

export type FamilyStudent = Partial<Pick<Student, 'studentId' | 'portalUserId' | 'mergedIntoStudentId' | 'primarySchoolId' | 'recordAccessBlocks'>>
  & { status?: string; guardians?: ReadonlyArray<Pick<Guardian, 'userId' | 'contactRestricted'> & Partial<Pick<Guardian, 'guardianId' | 'contactId' | 'email'>>> };

/** Whether the student is still at the school (at `schoolId`, when given): not left, not merged into another record. */
export function studentIsCurrent(student: FamilyStudent, schoolId?: string): boolean {
  if ((student.status && LEFT_STUDENT_STATUSES.has(student.status)) || student.mergedIntoStudentId) return false;
  return !schoolId || !student.primarySchoolId || student.primarySchoolId === schoolId;
}

/** Whether this guardian may be messaged: linked to a login and without a custody or no-contact restriction. */
export function guardianMayReceive(g: Pick<Guardian, 'userId' | 'contactRestricted'>): g is Pick<Guardian, 'contactRestricted'> & { userId: string } {
  return !!g.userId && !g.contactRestricted;
}

/** Whether this person may not be told about the child: record access closed, or a custody or no-contact restriction. */
export function isRestrictedGuardian(student: FamilyStudent | null | undefined, userId: string): boolean {
  return userRecordBlocked(student as Student | null | undefined, userId)
    || !!student?.guardians?.some((g) => g.userId === userId && g.contactRestricted);
}

/** Whether the person has an entry on the student and every one of their entries may be messaged. */
export function isOpenGuardian(student: FamilyStudent, userId: string): boolean {
  const own = student.guardians?.filter((g) => g.userId === userId) ?? [];
  return own.length > 0 && own.every(guardianMayReceive) && !userRecordBlocked(student as Student, userId);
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
    for (const g of readingGuardians(s)) if (guardianMayReceive(g)) out.add(`guardian:${g.userId}`);
    if (opts.includeStudent && s.portalUserId && s.studentId) out.add(`student:${s.studentId}`);
  }
  return [...out].sort();
}

/** The guardian party keys alone for one student, by the same rule. */
export function guardianRecipients(student: FamilyStudent, schoolId?: string): string[] {
  return familyRecipients([student], { schoolId });
}

export interface SkippedRecipients { restricted: number; left: number; otherSchool: number }

/** How many linked guardians the rule left out, by reason: counts only, for a send's log line. */
export function skippedRecipients(students: Iterable<FamilyStudent>, schoolId?: string): SkippedRecipients {
  const out: SkippedRecipients = { restricted: 0, left: 0, otherSchool: 0 };
  for (const s of students) {
    const all = (s.guardians ?? []).filter((g) => !!g.userId);
    const linked = readingGuardians(s).filter((g) => !!g.userId);
    out.restricted += all.length - linked.length;
    if (!studentIsCurrent(s)) out.left += linked.length;
    else if (!studentIsCurrent(s, schoolId)) out.otherSchool += linked.length;
    else out.restricted += linked.filter((g) => g.contactRestricted).length;
  }
  return out;
}
