/**
 * Fee applicability (grade, enrollment type and opt-in assignment) — the
 * single rule shared by bulk preview and both bulk generation paths (#477,
 * #1589).
 *
 * A fee structure with an empty `gradeLevels` applies to every grade; one
 * with entries applies only to those grades. The rule already existed in
 * three places that disagreed: `generate()` enforced it but only when the
 * caller passed `dto.gradeLevel`, which neither bulk path did, so bulk wrote
 * every selected fee onto every student regardless of grade. Preview never
 * evaluated it at all, so its `eligibleCount` overstated the batch.
 */

import type { FeeEnrollmentType } from '@aibrains/shared-types';

/** Minimal shape needed to decide applicability. */
export interface GradeScopedFee {
  gradeLevels: string[];
}

/**
 * Whether `fee` may be billed to a student in `gradeLevel`.
 *
 * An unknown grade returns `true`: the caller could not resolve the student's
 * grade, and silently dropping a fee on that basis would under-bill without
 * telling anyone. Callers that need a resolved grade must check for one
 * themselves — see `partitionFeesByGrade`.
 */
export function feeAppliesToGrade(fee: GradeScopedFee, gradeLevel?: string): boolean {
  if (!gradeLevel) return true;
  if (fee.gradeLevels.length === 0) return true;
  return fee.gradeLevels.includes(gradeLevel);
}

/**
 * Split `fees` into the ones billable to `gradeLevel` and the ones that are
 * not. `applicable` preserves input order.
 *
 * `gradeResolved` is false when no grade was supplied, in which case every fee
 * lands in `applicable` and no student should be skipped on grade grounds.
 */
export function partitionFeesByGrade<T extends GradeScopedFee>(
  fees: T[],
  gradeLevel?: string,
): { applicable: T[]; excluded: T[]; gradeResolved: boolean } {
  if (!gradeLevel) {
    return { applicable: [...fees], excluded: [], gradeResolved: false };
  }
  const applicable: T[] = [];
  const excluded: T[] = [];
  for (const fee of fees) {
    if (feeAppliesToGrade(fee, gradeLevel)) applicable.push(fee);
    else excluded.push(fee);
  }
  return { applicable, excluded, gradeResolved: true };
}

/**
 * A student's enrollment type in the fees' vocabulary. Academics records a
 * new admission as `new`; fee structures call it `new_admission`. Anything
 * unrecognised is unknown.
 */
export function toFeeEnrollmentType(value: string | null | undefined): FeeEnrollmentType | null {
  switch (value) {
    case 'new':
    case 'new_admission':
      return 'new_admission';
    case 'transfer':
    case 'returning':
    case 're_enrollment':
      return value;
    default:
      return null;
  }
}

/** Minimal shape needed to decide enrollment-type applicability. */
export interface EnrollmentScopedFee {
  enrollmentTypes?: readonly string[];
}

/** Whether the fee is limited to some enrollment types (empty = every type). */
export function feeRestrictsEnrollmentType(fee: EnrollmentScopedFee): boolean {
  return (fee.enrollmentTypes?.length ?? 0) > 0;
}

/**
 * Whether `fee` may be billed to a student of `enrollmentType`. An unknown
 * type applies, by the same reasoning as an unknown grade: the caller could
 * not place the student, and dropping the fee on that basis would under-bill
 * without telling anyone.
 */
export function feeAppliesToEnrollmentType(
  fee: EnrollmentScopedFee,
  enrollmentType?: FeeEnrollmentType | null,
): boolean {
  if (!enrollmentType) return true;
  if (!feeRestrictsEnrollmentType(fee)) return true;
  return fee.enrollmentTypes!.includes(enrollmentType);
}

export type FeeNotApplicableReason = 'grade' | 'enrollment_type' | 'not_assigned';

/** Minimal shape needed to decide opt-in applicability (#1589). */
export interface AssignmentScopedFee {
  feeStructureId?: string;
  assignmentMode?: 'grade' | 'opt_in';
}

export function isOptInFee(fee: AssignmentScopedFee): boolean {
  return fee.assignmentMode === 'opt_in';
}

/** What the server knows about a student when deciding which fees apply. */
export interface StudentBillingContext {
  gradeLevel?: string | null;
  enrollmentType?: FeeEnrollmentType | null;
  /**
   * The requested opt-in fee ids the student has an assignment for on the
   * billing date. Unknown (undefined) bills no opt-in fee: unlike an unknown
   * grade, an opt-in fee is billed only to students known to take it.
   */
  assignedFeeIds?: ReadonlySet<string>;
}

/**
 * Why `fee` does not apply to the student, or null when it does. Grade is
 * checked first, then enrollment type, then the opt-in assignment.
 */
export function feeNotApplicableReason(
  fee: GradeScopedFee & EnrollmentScopedFee & AssignmentScopedFee,
  student: StudentBillingContext,
): FeeNotApplicableReason | null {
  if (!feeAppliesToGrade(fee, student.gradeLevel ?? undefined)) return 'grade';
  if (!feeAppliesToEnrollmentType(fee, student.enrollmentType)) return 'enrollment_type';
  if (isOptInFee(fee) && !(fee.feeStructureId && student.assignedFeeIds?.has(fee.feeStructureId))) {
    return 'not_assigned';
  }
  return null;
}

/**
 * Split `fees` into the ones billable to the student and the ones that are
 * not, with the reason. `applicable` preserves input order.
 */
export function partitionFeesForStudent<T extends GradeScopedFee & EnrollmentScopedFee & AssignmentScopedFee>(
  fees: T[],
  student: StudentBillingContext,
): { applicable: T[]; excluded: Array<{ fee: T; reason: FeeNotApplicableReason }> } {
  const applicable: T[] = [];
  const excluded: Array<{ fee: T; reason: FeeNotApplicableReason }> = [];
  for (const fee of fees) {
    const reason = feeNotApplicableReason(fee, student);
    if (reason) excluded.push({ fee, reason });
    else applicable.push(fee);
  }
  return { applicable, excluded };
}
