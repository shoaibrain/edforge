/**
 * Academic Year Schemas - Identity Service
 * 
 * Zod schemas for academic year, grading periods, and holiday management DTOs.
 */

import { z } from 'zod';
import { isoDateSchema, createPaginatedResponseSchema } from '../common';
import { academicCalendarTypeSchema } from './school.schema';
import { holidaySeedProvenanceSchema } from './holiday-seed.schema';
import { calendarDayOfWeekSchema } from './calendar-date.schema';

// ============================================
// Enums
// ============================================

export const academicYearStatusSchema = z.enum(['planning', 'active', 'completed', 'archived']);
export type AcademicYearStatus = z.infer<typeof academicYearStatusSchema>;

export const termTypeSchema = z.enum(['semester', 'quarter', 'trimester', 'year']);
export type TermType = z.infer<typeof termTypeSchema>;

export const holidayTypeSchema = z.enum([
  'federal',
  'state',
  'school',
  'break',
  'professional_development',
]);
export type HolidayType = z.infer<typeof holidayTypeSchema>;

// ============================================
// Create Academic Year Schema
// ============================================

export const createAcademicYearSchema = z.object({
  name: z.string().min(4).max(20),
  shortName: z.string().max(10).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format'),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format'),
  /** BS start date in YYYY/MM/DD format (stored alongside Gregorian for display) */
  startDateBS: z.string().regex(/^\d{4}\/\d{2}\/\d{2}$/, 'Must be YYYY/MM/DD format').optional(),
  /** BS end date in YYYY/MM/DD format */
  endDateBS: z.string().regex(/^\d{4}\/\d{2}\/\d{2}$/, 'Must be YYYY/MM/DD format').optional(),
  calendarType: academicCalendarTypeSchema.default('semester').optional(),
  setAsCurrent: z.boolean().default(false).optional(),
});

export type CreateAcademicYearDto = z.infer<typeof createAcademicYearSchema>;

// ============================================
// Update Academic Year Schema
// ============================================

export const updateAcademicYearSchema = z.object({
  name: z.string().min(4).max(20).optional(),
  shortName: z.string().max(10).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  calendarType: academicCalendarTypeSchema.optional(),
});

export type UpdateAcademicYearDto = z.infer<typeof updateAcademicYearSchema>;

// ============================================
// Update Academic Year Status Schema
// ============================================

export const updateAcademicYearStatusSchema = z.object({
  status: academicYearStatusSchema,
  override: z.boolean().optional(),
  overrideReason: z.string().trim().min(5).max(500).optional(),
});

export type UpdateAcademicYearStatusDto = z.infer<typeof updateAcademicYearStatusSchema>;

// ============================================
// Academic Year Response Schema
// ============================================

export const academicYearResponseSchema = z.object({
  /** #1723 — true when a create matched a row that already existed (a retried setup); nothing was written. */
  alreadyExisted: z.boolean().optional(),
  yearId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  shortName: z.string().optional(),
  startDate: z.string(),
  endDate: z.string(),
  startDateBS: z.string().optional(),
  endDateBS: z.string().optional(),
  status: academicYearStatusSchema,
  isCurrent: z.boolean(),
  calendarType: academicCalendarTypeSchema,
  rolledOverFromYearId: z.string().optional(),
  enrollmentsClosedAt: isoDateSchema.optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type AcademicYearResponseDto = z.infer<typeof academicYearResponseSchema>;

// ============================================
// Academic Year List Response Schema
// ============================================

export const academicYearListResponseSchema = createPaginatedResponseSchema(academicYearResponseSchema);
export type AcademicYearListResponseDto = z.infer<typeof academicYearListResponseSchema>;

// ============================================
// Academic Year Rollover Schemas (RO-01a)
// ============================================

export const rolloverAcademicYearSchema = z.object({
  dryRun: z.boolean().default(false).optional(),
  /** Optional display name override for the new academic year (auto-derived if omitted). */
  name: z.string().min(4).max(20).optional(),
  /** Optional shortName override for the new academic year (auto-derived if omitted). */
  shortName: z.string().max(10).optional(),
  /** Explicit calendar system override; omitted resolves from tenant settings / archetype. */
  calendarSystem: z.enum(['bikram_sambat', 'gregorian']).optional(),
  /** Copy year-bounded bell schedules into the target year (default true). */
  copyBellSchedules: z.boolean().default(true).optional(),
});

export type RolloverAcademicYearDto = z.infer<typeof rolloverAcademicYearSchema>;

export const rolloverTargetYearPlanSchema = z.object({
  action: z.enum(['create', 'already_exists']),
  yearId: z.string().optional(),
  name: z.string(),
  shortName: z.string().optional(),
  startDate: z.string(),
  endDate: z.string(),
  startDateBS: z.string().optional(),
  endDateBS: z.string().optional(),
  status: academicYearStatusSchema,
  isCurrent: z.boolean(),
  calendarType: academicCalendarTypeSchema,
  rolledOverFromYearId: z.string(),
  clamped: z.boolean(),
  monthEndPreserved: z.boolean(),
});
export type RolloverTargetYearPlan = z.infer<typeof rolloverTargetYearPlanSchema>;

export const rolloverTermPlanSchema = z.object({
  action: z.enum(['create', 'already_exists']),
  sourceTermId: z.string(),
  termId: z.string().optional(),
  name: z.string(),
  shortName: z.string().optional(),
  termType: termTypeSchema,
  sequence: z.number().int(),
  sourceStartDate: z.string(),
  sourceEndDate: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  startDateBS: z.string().optional(),
  endDateBS: z.string().optional(),
  gradesDueDate: z.string().optional(),
  reportCardDate: z.string().optional(),
  clamped: z.boolean(),
  monthEndPreserved: z.boolean(),
});
export type RolloverTermPlan = z.infer<typeof rolloverTermPlanSchema>;

export const rolloverBellSchedulePlanSchema = z.object({
  action: z.enum(['carry_forward', 'create', 'already_exists']),
  sourceBellScheduleId: z.string(),
  bellScheduleId: z.string().optional(),
  bellScheduleName: z.string(),
  dayType: z.string(),
  effectiveDate: z.string(),
  endDate: z.string().optional(),
  isDefault: z.boolean(),
});
export type RolloverBellSchedulePlan = z.infer<typeof rolloverBellSchedulePlanSchema>;

export const rolloverAcademicYearResponseSchema = z.object({
  dryRun: z.boolean(),
  alreadyExists: z.boolean(),
  calendarSystem: z.enum(['bikram_sambat', 'gregorian']),
  sourceYearId: z.string(),
  targetYear: rolloverTargetYearPlanSchema,
  terms: z.array(rolloverTermPlanSchema),
  schoolWeek: z.object({
    schoolDays: z.array(calendarDayOfWeekSchema),
    action: z.literal('preserved'),
  }),
  bellSchedules: z.array(rolloverBellSchedulePlanSchema),
  summary: z.object({
    yearCreated: z.boolean(),
    termsCreated: z.number().int().min(0),
    termsExisting: z.number().int().min(0),
    bellSchedulesCreated: z.number().int().min(0),
    bellSchedulesCarriedForward: z.number().int().min(0),
  }),
});

export type RolloverAcademicYearResponseDto = z.infer<typeof rolloverAcademicYearResponseSchema>;

// ============================================
// Grading Period Schemas
// ============================================

const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const createGradingPeriodSchema = z.object({
  name: z.string().min(2).max(50),
  shortName: z.string().max(10).optional(),
  termType: termTypeSchema,
  sequence: z.number().int().min(1).max(12),
  startDate: z.string().regex(isoDateRegex),
  endDate: z.string().regex(isoDateRegex),
  gradesDueDate: z.string().regex(isoDateRegex).optional(),
  reportCardDate: z.string().regex(isoDateRegex).optional(),
  academicSessionId: z.string().uuid().optional(),  // Link to AcademicSession (Ed-Fi)

  // Sprint S1 — term-scoped exam window. Optional; when present, service-layer
  // auto-syncs `exam_window` CalendarDate rows (S1.3). Server enforces:
  //   startDate <= examStartDate <= examEndDate <= endDate
  // and emits errorCode `EXAM_DATES_OUT_OF_TERM_RANGE` on violation.
  examStartDate: z.string().regex(isoDateRegex).optional(),
  examEndDate: z.string().regex(isoDateRegex).optional(),
});

export type CreateGradingPeriodDto = z.infer<typeof createGradingPeriodSchema>;

export const updateGradingPeriodSchema = z.object({
  name: z.string().min(2).max(50).optional(),
  shortName: z.string().max(10).optional(),
  startDate: z.string().regex(isoDateRegex).optional(),
  endDate: z.string().regex(isoDateRegex).optional(),
  gradesDueDate: z.string().regex(isoDateRegex).optional(),
  reportCardDate: z.string().regex(isoDateRegex).optional(),
  isActive: z.boolean().optional(),
  academicSessionId: z.string().uuid().optional(),  // Link to AcademicSession (Ed-Fi)
  examStartDate: z.string().regex(isoDateRegex).nullable().optional(),
  examEndDate: z.string().regex(isoDateRegex).nullable().optional(),
});

export type UpdateGradingPeriodDto = z.infer<typeof updateGradingPeriodSchema>;

export const gradingPeriodResponseSchema = z.object({
  /** #1723 — true when a create matched a row that already existed (a retried setup); nothing was written. */
  alreadyExisted: z.boolean().optional(),
  termId: z.string(),
  yearId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  shortName: z.string().optional(),
  termType: termTypeSchema,
  sequence: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  gradesDueDate: z.string().optional(),
  reportCardDate: z.string().optional(),
  isActive: z.boolean(),
  academicSessionId: z.string().uuid().optional(),
  examStartDate: z.string().optional(),
  examEndDate: z.string().optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type GradingPeriodResponseDto = z.infer<typeof gradingPeriodResponseSchema>;

export const gradingPeriodListResponseSchema = createPaginatedResponseSchema(gradingPeriodResponseSchema);
export type GradingPeriodListResponseDto = z.infer<typeof gradingPeriodListResponseSchema>;

// ============================================
// Holiday Schemas
// ============================================

export const createHolidaySchema = z.object({
  name: z.string().min(2).max(100),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  holidayType: holidayTypeSchema,
  affectsStudents: z.boolean().default(true).optional(),
  affectsStaff: z.boolean().default(true).optional(),
  source: holidaySeedProvenanceSchema.optional(),
});

export type CreateHolidayDto = z.infer<typeof createHolidaySchema>;

export const bulkCreateHolidaysSchema = z.object({
  holidays: z.array(createHolidaySchema),
});

export type BulkCreateHolidaysDto = z.infer<typeof bulkCreateHolidaysSchema>;

export const holidayProposedChangeSchema = z.object({
  field: z.string(),
  currentValue: z.union([z.string(), z.boolean(), z.null()]),
  proposedValue: z.union([z.string(), z.boolean(), z.null()]),
});

export type HolidayProposedChange = z.infer<typeof holidayProposedChangeSchema>;

export const holidayResponseSchema = z.object({
  holidayId: z.string(),
  yearId: z.string(),
  schoolId: z.string(),
  name: z.string(),
  date: z.string(),
  endDate: z.string().optional(),
  holidayType: holidayTypeSchema,
  affectsStudents: z.boolean(),
  affectsStaff: z.boolean(),
  source: holidaySeedProvenanceSchema.optional(),
  reconciled: z.enum(['created', 'confirmed', 'updated', 'moved', 'conflict']).optional(),
  movedFrom: z.object({
    date: z.string(),
    endDate: z.string().optional(),
  }).optional(),
  proposedChanges: z.array(holidayProposedChangeSchema).optional(),
  createdAt: isoDateSchema,
});

export type HolidayResponseDto = z.infer<typeof holidayResponseSchema>;

export const holidayListResponseSchema = createPaginatedResponseSchema(holidayResponseSchema);
export type HolidayListResponseDto = z.infer<typeof holidayListResponseSchema>;

