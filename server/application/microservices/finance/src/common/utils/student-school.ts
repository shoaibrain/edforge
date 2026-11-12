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
