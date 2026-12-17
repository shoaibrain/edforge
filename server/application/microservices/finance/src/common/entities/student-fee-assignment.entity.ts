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
