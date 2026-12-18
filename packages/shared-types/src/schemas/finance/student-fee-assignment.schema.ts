/**
 * Student fee assignments (#1589) — which students an `opt_in` fee
 * structure bills.
 *
 *   GET    /finance/schools/:schoolId/fee-structures/:feeStructureId/assignments
 *   POST   /finance/schools/:schoolId/fee-structures/:feeStructureId/assignments/bulk
 *   DELETE /finance/schools/:schoolId/fee-structures/:feeStructureId/assignments/:studentId
 *   GET    /finance/schools/:schoolId/students/:studentId/fee-assignments
 *
 * An assignment covers a billing date when
 * `effectiveFrom <= date && (!effectiveTo || date <= effectiveTo)`. An ended
 * assignment still covers the dates before its `effectiveTo`.
 */

import { z } from 'zod';
import { dateSchema } from '../common';

export const studentFeeAssignmentStatusEnum = z.enum(['active', 'ended']);
export type StudentFeeAssignmentStatus = z.infer<typeof studentFeeAssignmentStatusEnum>;

export const studentFeeAssignmentSchema = z.object({
  schoolId: z.string(),
  feeStructureId: z.string(),
  studentId: z.string(),
  /** AD ISO YYYY-MM-DD. */
  effectiveFrom: z.string(),
  effectiveTo: z.string().optional(),
  status: studentFeeAssignmentStatusEnum,
  version: z.number().int().min(1),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  updatedBy: z.string(),
});
export type StudentFeeAssignment = z.infer<typeof studentFeeAssignmentSchema>;

export const studentFeeAssignmentListQuerySchema = z.object({
  status: z.enum(['active', 'ended', 'all']).default('active'),
});
export type StudentFeeAssignmentListQuery = z.infer<typeof studentFeeAssignmentListQuerySchema>;

export const STUDENT_FEE_ASSIGNMENT_BULK_MAX = 200;
/** #1948 — the most students one group-targeted call assigns or ends. */
export const STUDENT_FEE_ASSIGNMENT_GROUP_MAX = 500;

export const bulkStudentFeeAssignmentSchema = z
  .object({
    studentIds: z
      .array(z.string().min(1).max(100))
      .min(1)
      .max(STUDENT_FEE_ASSIGNMENT_BULK_MAX)
      .refine((ids) => new Set(ids).size === ids.length, 'studentIds must be unique')
      .optional(),
    /** #1948 — a saved academics group instead of studentIds: its students on `effectiveFrom` (assign) or today (end). */
    groupId: z.string().min(1).max(100).optional(),
    action: z.enum(['assign', 'end']),
    /** Required for `assign`; ignored for `end`. */
    effectiveFrom: dateSchema.optional(),
    /** For `assign`, the optional last covered day; for `end`, the last covered day (default: the school's today). */
    effectiveTo: dateSchema.optional(),
  })
  .refine((v) => !!v.studentIds !== !!v.groupId, {
    message: 'give studentIds or groupId, not both',
    path: ['groupId'],
  })
  .refine((v) => v.action !== 'assign' || !!v.effectiveFrom, {
    message: 'effectiveFrom is required to assign',
    path: ['effectiveFrom'],
  })
  .refine((v) => !v.effectiveFrom || !v.effectiveTo || v.effectiveFrom <= v.effectiveTo, {
    message: 'effectiveTo must not be before effectiveFrom',
    path: ['effectiveTo'],
  });
export type BulkStudentFeeAssignmentDto = z.infer<typeof bulkStudentFeeAssignmentSchema>;

export const studentFeeAssignmentFailureCodeEnum = z.enum([
  'STUDENT_NOT_IN_SCHOOL',
  'FEE_ASSIGNMENT_NOT_FOUND',
]);
export type StudentFeeAssignmentFailureCode = z.infer<typeof studentFeeAssignmentFailureCodeEnum>;

export const bulkStudentFeeAssignmentResultSchema = z.object({
  action: z.enum(['assign', 'end']),
  /** Created or changed by this request. */
  changed: z.array(z.string()),
  /** Already in the requested state; nothing was written. */
  unchanged: z.array(z.string()),
  failed: z.array(z.object({ studentId: z.string(), code: studentFeeAssignmentFailureCodeEnum })),
});
export type BulkStudentFeeAssignmentResult = z.infer<typeof bulkStudentFeeAssignmentResultSchema>;
