/**
 * Student fee assignment (#1589) — a student billed an `opt_in` fee.
 *
 *   PK tenantId   SK FEE_ASSIGNMENT#{schoolId}#{feeChainId}#{studentId}
 *     gsi2pk TENANT#{tid}#STUDENT#{studentId}
 *     gsi2sk FEE_ASSIGNMENT#{schoolId}#{feeChainId}   ← a student's assignments
 *
 * `feeChainId` is the fee's version-chain root (`versionParentId`, else its
 * own id), so a price change, which creates a new version, keeps every
 * assignment. The row is stored on that id under `feeStructureId`.
 *
 * Uses the existing table and GSI2 only; no new index.
 *
 * #1947 — when a later period replaces a closed one that does not overlap it,
 * the closed one is kept as a FEE_ASSIGNMENT_PERIOD row under
 *   SK FEE_ASSIGNMENT#{schoolId}#{feeChainId}#{studentId}#{effectiveFrom}
 * and the assignment is flagged `earlierPeriods`, so a late invoice dated in
 * the earlier period still finds it. Periods never overlap, so a billing date
 * is covered at most once: nothing is billed twice.
 */

import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity } from './base.entity';
import type { StudentFeeAssignmentStatus } from '@aibrains/shared-types';

export interface StudentFeeAssignmentEntity extends BaseEntity {
  entityType: 'FEE_ASSIGNMENT';
  schoolId: string;
  /** The fee's version-chain root. */
  feeStructureId: string;
  studentId: string;
  /** AD ISO YYYY-MM-DD. */
  effectiveFrom: string;
  effectiveTo?: string;
  status: StudentFeeAssignmentStatus;
  /** #1947 — the residential stay whose period this is, when academics wrote it. */
  residencyId?: string;
  /** #1947 — earlier closed periods are kept as FEE_ASSIGNMENT_PERIOD rows. */
  earlierPeriods?: boolean;
  /** Soft-delete axis, orthogonal to `status` (P1d — never in response DTOs). */
  isActive: boolean;
  gsi2pk: string;
  gsi2sk: string;
}

/** The id assignments are stored under for `fee`: its version-chain root. */
export function feeAssignmentChainId(fee: { feeStructureId: string; versionParentId?: string }): string {
  return fee.versionParentId || fee.feeStructureId;
}

/** Whether the assignment bills its fee on `date` (AD ISO YYYY-MM-DD). */
export function assignmentCovers(
  assignment: Pick<StudentFeeAssignmentEntity, 'effectiveFrom' | 'effectiveTo' | 'isActive'>,
  date: string,
): boolean {
  if (assignment.isActive === false) return false;
  if (assignment.effectiveFrom > date) return false;
  return !assignment.effectiveTo || date <= assignment.effectiveTo;
}

export function studentFeeAssignmentGsi2sk(schoolId: string, feeChainId: string): string {
  return `FEE_ASSIGNMENT#${schoolId}#${feeChainId}`;
}

export function createStudentFeeAssignmentEntity(
  tenantId: string,
  schoolId: string,
  feeChainId: string,
  studentId: string,
  dates: { effectiveFrom: string; effectiveTo?: string },
  userId: string,
  now: string,
): StudentFeeAssignmentEntity {
  return {
    tenantId,
    entityKey: EntityKeyBuilder.feeAssignment(schoolId, feeChainId, studentId),
    entityType: 'FEE_ASSIGNMENT',
    schoolId,
    feeStructureId: feeChainId,
    studentId,
    effectiveFrom: dates.effectiveFrom,
    ...(dates.effectiveTo ? { effectiveTo: dates.effectiveTo } : {}),
    status: 'active',
    isActive: true,
    gsi2pk: GSIKeyBuilder.studentScope(tenantId, studentId),
    gsi2sk: studentFeeAssignmentGsi2sk(schoolId, feeChainId),
    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}

/** #1947 — an earlier, closed period of a student's assignment (see the header). */
export interface FeeAssignmentPeriodEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'FEE_ASSIGNMENT_PERIOD';
  schoolId: string;
  /** The fee's version-chain root. */
  feeStructureId: string;
  studentId: string;
  effectiveFrom: string;
  effectiveTo: string;
  status: 'ended';
  isActive: true;
  residencyId?: string;
  createdAt: string;
  createdBy: string;
}

export function createFeeAssignmentPeriodEntity(
  tenantId: string,
  schoolId: string,
  feeChainId: string,
  studentId: string,
  period: { effectiveFrom: string; effectiveTo: string; residencyId?: string },
  userId: string,
  now: string,
): FeeAssignmentPeriodEntity {
  return {
    tenantId,
    entityKey: EntityKeyBuilder.feeAssignmentPeriod(schoolId, feeChainId, studentId, period.effectiveFrom),
    entityType: 'FEE_ASSIGNMENT_PERIOD',
    schoolId,
    feeStructureId: feeChainId,
    studentId,
    effectiveFrom: period.effectiveFrom,
    effectiveTo: period.effectiveTo,
    status: 'ended',
    isActive: true,
    ...(period.residencyId ? { residencyId: period.residencyId } : {}),
    createdAt: now,
    createdBy: userId,
  };
}
