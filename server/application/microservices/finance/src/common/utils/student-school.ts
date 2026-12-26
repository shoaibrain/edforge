import { NotFoundException } from '@nestjs/common';
import { FinanceErrors } from '../errors/finance-errors';

/**
 * F-19: academics answers a student lookup even when the student belongs to
 * another school than the one asked for, so a caller that bills or credits a
 * student at `schoolId` checks the school academics reports. Refuses with 404
 * STUDENT_NOT_IN_SCHOOL when it is a different school.
 */
export function assertStudentInSchool(info: { schoolId?: string } | null | undefined, studentId: string, schoolId: string): void {
  if (info?.schoolId && info.schoolId !== schoolId) {
    throw new NotFoundException({
      code: FinanceErrors.STUDENT_NOT_IN_SCHOOL,
      message: `Student ${studentId} is not a student of this school`,
    });
  }
}

/**
 * For the paths with no other proof the student exists at `schoolId`
 * (credit notes, the enrollment webhook): a student academics cannot confirm
 * is refused too, not only one it places elsewhere.
 */
export function assertStudentConfirmedInSchool<T extends { schoolId?: string }>(
  info: T | null | undefined,
  studentId: string,
  schoolId: string,
): asserts info is T {
  if (!info) {
    throw new NotFoundException({
      code: FinanceErrors.STUDENT_NOT_IN_SCHOOL,
      message: `Student ${studentId} could not be confirmed as a student of this school`,
    });
  }
  assertStudentInSchool(info, studentId, schoolId);
}

/** The same test as `assertStudentConfirmedInSchool`, for callers that collect or skip instead of refusing at once. */
export function isStudentAtSchool(info: { schoolId?: string } | null | undefined, schoolId: string): boolean {
  return !!info && (!info.schoolId || info.schoolId === schoolId);
}
