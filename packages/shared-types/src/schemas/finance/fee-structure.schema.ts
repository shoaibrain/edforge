/**
 * Fee Structure Schemas
 *
 * Defines billable items a school charges students.
 * Admin configures these; the system generates invoices from them.
 */

import { z } from 'zod';
import { feeTypeEnum, feeFrequencyEnum, taxTypeEnum, currencyEnum, amountSchema, taxRateSchema, enrollmentTypeEnum, moneyAmount } from './common';
import { uuidSchema, isoDateSchema, dateSchema } from '../common';

// ============================================================================
// ASSIGNMENT MODE
// ============================================================================

/**
 * `grade`: billed to every student in `gradeLevels`.
 * `opt_in`: billed only to students with a StudentFeeAssignment covering the
 * billing date (bus routes, hostel, meals, clubs).
 */
export const feeAssignmentModeEnum = z.enum(['grade', 'opt_in']);
export type FeeAssignmentMode = z.infer<typeof feeAssignmentModeEnum>;

// ============================================================================
// DUE DATE RULE
// ============================================================================

export const dueDateRuleSchema = z.object({
  /**
   * Billing applies it to the invoice's issue date when the operator types no
   * due date: `days_after_issue` (`days`), `fixed_day_of_next_month`
   * (`dayOfMonth`, in the month after the issue date) and `fixed_day_of_month`
   * (the next such day after it). The enrollment types apply to enrollment
   * billing and, on other invoices, count from the issue date.
   */
  type: z.enum([
    'days_after_enrollment', 'fixed_day_of_month', 'on_enrollment', 'days_after_issue', 'fixed_day_of_next_month',
  ]),
  days: z.number().int().min(1).max(365).optional(),
  dayOfMonth: z.number().int().min(1).max(28).optional(),
});

export type DueDateRule = z.infer<typeof dueDateRuleSchema>;

// ============================================================================
// RESPONSE
// ============================================================================

export const feeStructureResponseSchema = z.object({
  id: uuidSchema,
  schoolId: uuidSchema,
  name: z.string(),
  description: z.string().optional(),
  academicYear: z.string(),
  academicYearId: uuidSchema,
  feeType: feeTypeEnum,
  amount: amountSchema,
  amountVaries: z.boolean().optional(),
  currency: currencyEnum,
  taxRate: z.number().min(0).max(100),
  taxType: taxTypeEnum,
  frequency: feeFrequencyEnum,
  gradeLevels: z.array(z.string()),
  assignmentMode: feeAssignmentModeEnum.optional().default('grade'),
  isActive: z.boolean(),
  autoApplyOnEnrollment: z.boolean().optional().default(false),
  proRateOnMidTermEntry: z.boolean().optional(),
  effectiveFrom: z.string(),
  effectiveTo: z.string().optional().nullable(),
  version: z.number().int().min(1),
  versionParentId: uuidSchema.optional().nullable(),
  templateParentId: uuidSchema.optional().nullable(),
  isOverride: z.boolean().optional().default(false),
  dueDateRule: dueDateRuleSchema.optional().nullable(),
  enrollmentTypes: z.array(enrollmentTypeEnum).optional().default([]),
  // #1512: prices the fee takes from later dates, in date order. A bill takes
  // the last one whose date is on or before its period's first day (or its
  // date, when it names no period); before the first, `amount` applies.
  priceSchedule: z.array(z.object({
    versionId: uuidSchema,
    effectiveFrom: z.string(),
    amount: amountSchema,
    taxRate: z.number().min(0).max(100),
    taxType: taxTypeEnum,
  })).optional(),
  // #1512: on the version a dated price change created, the fee whose price it changes.
  scheduledForFeeStructureId: uuidSchema.optional(),
  // #1512: the reason given for this version's price change.
  changeReason: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type FeeStructure = z.infer<typeof feeStructureResponseSchema>;

// ============================================================================
// CREATE
// ============================================================================

export const createFeeStructureSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  academicYear: z.string().min(1).max(20),
  academicYearId: uuidSchema,
  feeType: feeTypeEnum,
  /** 0 only with `amountVaries`; the server refuses any other zero. */
  amount: moneyAmount({ allowZero: true }),
  /** No set price: whoever bills it types the amount. Only with `frequency: 'one_time'`. */
  amountVaries: z.boolean().optional(),
  currency: currencyEnum.optional(),
  taxRate: taxRateSchema,
  taxType: taxTypeEnum.default('none'),
  frequency: feeFrequencyEnum,
  gradeLevels: z.array(z.string().min(1).max(10)).default([]),
  assignmentMode: feeAssignmentModeEnum.default('grade'),
  autoApplyOnEnrollment: z.boolean().optional().default(false),
  proRateOnMidTermEntry: z.boolean().optional().default(false),
  effectiveFrom: dateSchema,
  effectiveTo: dateSchema.optional(),
  dueDateRule: dueDateRuleSchema.optional(),
  enrollmentTypes: z.array(enrollmentTypeEnum).default([]),
});

export type CreateFeeStructureDto = z.infer<typeof createFeeStructureSchema>;

// ============================================================================
// UPDATE
// ============================================================================

export const updateFeeStructureSchema = z.object({
  /** The `version` the page read. A record changed since then is refused (409 VERSION_CONFLICT). */
  expectedVersion: z.number().int().min(0).optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).optional(),
  amount: moneyAmount().optional(),
  taxRate: taxRateSchema.optional(),
  taxType: taxTypeEnum.optional(),
  frequency: feeFrequencyEnum.optional(),
  gradeLevels: z.array(z.string().min(1).max(10)).optional(),
  assignmentMode: feeAssignmentModeEnum.optional(),
  isActive: z.boolean().optional(),
  autoApplyOnEnrollment: z.boolean().optional(),
  proRateOnMidTermEntry: z.boolean().optional(),
  effectiveFrom: dateSchema.optional(),
  effectiveTo: dateSchema.optional().nullable(),
  dueDateRule: dueDateRuleSchema.optional().nullable(),
  enrollmentTypes: z.array(enrollmentTypeEnum).optional(),
  reason: z.string().max(500).optional(),
});

export type UpdateFeeStructureDto = z.infer<typeof updateFeeStructureSchema>;

// ============================================================================
// FILTER
// ============================================================================

export const feeStructureFilterSchema = z.object({
  feeType: feeTypeEnum.optional(),
  frequency: feeFrequencyEnum.optional(),
  academicYear: z.string().optional(),
  gradeLevel: z.string().optional(),
  isActive: z.coerce.boolean().optional(),
  searchTerm: z.string().max(100).optional(),
});

export type FeeStructureFilterDto = z.infer<typeof feeStructureFilterSchema>;

// ============================================================================
// USAGE (GET /finance/schools/:schoolId/fee-structures/usage)
// ============================================================================

/** `academicYear` (the label) or `academicYearId`; one is required. */
export const feeStructureUsageQuerySchema = z.object({
  academicYear: z.string().min(1).optional(),
  academicYearId: z.string().min(1).optional(),
}).refine((q) => !!q.academicYear || !!q.academicYearId, 'academicYear or academicYearId is required');

export type FeeStructureUsageQuery = z.infer<typeof feeStructureUsageQuerySchema>;

/**
 * What one fee billed in the year, across every id that is the same fee (its
 * versions, copies, and a deleted fee with its replacement).
 *
 * - `familyId`: the version-chain root of `currentFeeStructureId`, the
 *   family's live fee (else its latest).
 * - `invoices`, `students`, `billed`, `paid`: over issued-and-later invoices
 *   (not drafts, not cancelled) with a line of the fee. `billed` is the sum
 *   of those lines; `paid` is each invoice's `amountPaid` spread over its
 *   lines in proportion to their totals. Lines an agreement priced in place of
 *   the fee are not counted.
 * - `drafts`, `draftTotal`: draft invoices with a line of the fee, and the
 *   sum of those lines. `draftsAtOldVersion`: those drafts whose line is not
 *   the current fee structure (an old price).
 * - `agreements`: active agreements today whose covered fee types include the
 *   fee's type. Absent when agreements could not be read.
 * - `neverBilled`: no invoice and no draft.
 */
export const feeStructureUsageItemSchema = z.object({
  familyId: z.string(),
  feeStructureIds: z.array(z.string()),
  currentFeeStructureId: z.string(),
  invoices: z.number().int(),
  students: z.number().int(),
  billed: z.number(),
  paid: z.number(),
  drafts: z.number().int(),
  draftTotal: z.number(),
  draftsAtOldVersion: z.number().int(),
  agreements: z.number().int().optional(),
  neverBilled: z.boolean(),
});

export type FeeStructureUsageItem = z.infer<typeof feeStructureUsageItemSchema>;

/** Every fee family of the year, unbilled ones included. `truncated`: the invoice read stopped at its budget. */
export const feeStructureUsageResponseSchema = z.object({
  schoolId: z.string(),
  academicYear: z.string(),
  items: z.array(feeStructureUsageItemSchema),
  truncated: z.boolean(),
});

export type FeeStructureUsageResponse = z.infer<typeof feeStructureUsageResponseSchema>;
