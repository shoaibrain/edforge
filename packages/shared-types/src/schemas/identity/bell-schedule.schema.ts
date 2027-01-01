/**
 * Bell Schedule Schemas - Identity Service
 * 
 * Zod schemas for bell schedule management with Ed-Fi alignment.
 * Ed-Fi: BellSchedule defines class periods and timing for a school day.
 */

import { z } from 'zod';
import { 
  timeSchema, 
  dateSchema, 
  isoDateSchema,
  createPaginatedResponseSchema 
} from '../common';

// ============================================
// Enums
// ============================================

/**
 * Day type for schedule application
 */
export const scheduleDayTypeSchema = z.enum([
  'regular',
  'early_release',
  'late_start',
  'assembly',
  'testing',
  'half_day',
  'special',
]);
export type ScheduleDayType = z.infer<typeof scheduleDayTypeSchema>;

/**
 * Period type
 */
export const periodTypeSchema = z.enum([
  'instructional',   // Regular class period
  'homeroom',
  'lunch',
  'recess',
  'passing',         // Passing time between classes
  'assembly',
  'advisory',
  'study_hall',
  'extracurricular',
]);
export type PeriodType = z.infer<typeof periodTypeSchema>;

// ============================================
// Class Period Schema (Ed-Fi aligned)
// ============================================

export const classPeriodSchema = z.object({
  // Ed-Fi Core
  classPeriodName: z.string().min(1).max(60),          // Ed-Fi: classPeriodName

  // The standalone ClassPeriod this block times on days this schedule applies.
  // When absent the server resolves it on save: first by the block's name, then
  // by its exact start and end, never by periodNumber (#1638 B1). Only lunch,
  // recess and passing blocks never take a class period; any other block type
  // (assembly, homeroom, advisory, …) can, if its name or time matches one.
  classPeriodId: z.string().uuid().optional(),

  // EdForge Extensions
  periodNumber: z.number().int().min(0).max(20),
  periodType: periodTypeSchema.default('instructional'),
  startTime: timeSchema,                                // HH:MM format
  endTime: timeSchema,                                  // HH:MM format
  durationMinutes: z.number().int().min(1).max(480),
  isAcademic: z.boolean().default(true),                // Whether this counts as instructional time

  // For rotating schedules
  dayOfWeek: z.array(z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'])).optional(),

  // Notes
  description: z.string().max(255).optional(),
}).refine(
  data => {
    const [startH, startM] = data.startTime.split(':').map(Number);
    const [endH, endM] = data.endTime.split(':').map(Number);
    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;
    return endMinutes > startMinutes;
  },
  { message: 'End time must be after start time' }
);

export type ClassPeriodDto = z.infer<typeof classPeriodSchema>;

// ============================================
// Create Bell Schedule Schema
// ============================================

export const createBellScheduleSchema = z.object({
  // Ed-Fi Core
  bellScheduleName: z.string().min(1).max(60),         // Ed-Fi: bellScheduleName
  alternateDayName: z.string().max(60).optional(),     // Ed-Fi: alternateDayName (e.g., "A Day", "B Day")
  
  // EdForge Extensions
  dayType: scheduleDayTypeSchema.default('regular'),
  classPeriods: z.array(classPeriodSchema).max(20),
  
  // Calculated from periods (can be overridden)
  totalInstructionalTime: z.number().int().min(0).optional(), // Ed-Fi: totalInstructionalTime (minutes)
  startTime: timeSchema.optional(),                    // Overall day start
  endTime: timeSchema.optional(),                      // Overall day end

  /**
   * #1638 B3/B5 — the grades this bell times (Ed-Fi BellSchedule.GradeLevel),
   * as the school labels them. A classroom follows the bell holding its
   * course's grade; a bell with none is school-wide.
   *
   * A bell WITH grades that carries both `startTime` and `endTime` is a shift:
   * its blocks are checked against those hours instead of the school's. A bell
   * without grades (every preset, every school-wide bell) is always checked
   * against the school's hours; its `startTime`/`endTime` are informational.
   *
   * Known limits: conflicts are counted within one `dayType` only (only regular bells stand
   * in for the default; other day types apply on the dates they are set on);
   * a course spanning grades on different bells follows the first of its
   * grades that has one.
   */
  gradeLevels: z.array(z.string().trim().min(1).max(40)).max(30).optional(),

  // Validity
  effectiveDate: dateSchema,
  endDate: dateSchema.optional(),
  isDefault: z.boolean().default(false),
  isActive: z.boolean().default(true),
  
  // Notes
  description: z.string().max(500).optional(),

  /**
   * #1727 — a bell that starts before today and replaces earlier bells ends
   * them in the past. Refused with 409 BELL_BACKDATED_SWAP unless this is
   * true. Not stored.
   */
  confirmBackdatedSwap: z.boolean().optional(),

  /**
   * #1749 — a school-wide bell that would end running bells with grades (the
   * shifts) is refused with 409 BELL_SUPERSEDES unless this is true. Not stored.
   */
  confirmSupersede: z.boolean().optional(),
});

export type CreateBellScheduleDto = z.infer<typeof createBellScheduleSchema>;

// ============================================
// Update Bell Schedule Schema
// ============================================

// endDate: null clears it, so a bell that was given an end can run open-ended again.
export const updateBellScheduleSchema = createBellScheduleSchema.partial().extend({
  /** The `version` the page read. A record changed since then is refused (409 VERSION_CONFLICT). */
  expectedVersion: z.number().int().min(0).optional(),
  endDate: dateSchema.nullable().optional(),
});

export type UpdateBellScheduleDto = z.infer<typeof updateBellScheduleSchema>;

// ============================================
// Bell Schedule Response Schema
// ============================================

export const bellScheduleResponseSchema = z.object({
  /** Changes with every write; send it back as `expectedVersion` on an update. */
  version: z.number().int().optional(),
  // Identifiers
  bellScheduleId: z.string().uuid(),
  schoolId: z.string().uuid(),
  tenantId: z.string().uuid(),
  
  // Ed-Fi Core
  bellScheduleName: z.string(),
  alternateDayName: z.string().optional(),
  totalInstructionalTime: z.number(),
  
  // EdForge Extensions
  dayType: scheduleDayTypeSchema,
  classPeriods: z.array(classPeriodSchema),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  gradeLevels: z.array(z.string()).optional(),
  
  // Validity
  effectiveDate: z.string(),
  endDate: z.string().optional(),
  isDefault: z.boolean(),
  isActive: z.boolean(),
  
  // Computed
  periodCount: z.number(),
  instructionalPeriodCount: z.number(),
  
  // Notes
  description: z.string().optional(),
  
  // Metadata
  createdAt: z.string(),
  updatedAt: z.string(),

  /** Bells this write ended the day before this one starts (a shift split, swap or merge). */
  endedBellScheduleIds: z.array(z.string()).optional(),
});

export type BellScheduleResponseDto = z.infer<typeof bellScheduleResponseSchema>;

// ============================================
// Bell Schedule List Response
// ============================================

export const bellScheduleListResponseSchema = createPaginatedResponseSchema(bellScheduleResponseSchema);
export type BellScheduleListResponseDto = z.infer<typeof bellScheduleListResponseSchema>;

// ============================================
// Bell Schedule Filter Schema
// ============================================

export const bellScheduleFilterSchema = z.object({
  schoolId: z.string().uuid().optional(),
  dayType: scheduleDayTypeSchema.optional(),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  effectiveOn: dateSchema.optional(),  // Find schedule effective on this date
  limit: z.coerce.number().min(1).max(100).default(20),
  cursor: z.string().optional(),
});

export type BellScheduleFilterDto = z.infer<typeof bellScheduleFilterSchema>;

/** GET /schools/:schoolId/bell-schedules query: every schedule, or those in effect on one date. */
export const bellScheduleListQuerySchema = z.object({
  effectiveOn: dateSchema.optional(),
});

export type BellScheduleListQueryDto = z.infer<typeof bellScheduleListQuerySchema>;

// ============================================
// Shift profile: the bell that times a date (R4B-11)
// ============================================

export const shiftBellSourceSchema = z.enum(['calendar_date', 'effective_default', 'class_periods']);
export type ShiftBellSource = z.infer<typeof shiftBellSourceSchema>;

export const shiftBellPeriodSchema = z.object({
  /** The standalone ClassPeriod this block times; null for a block that maps to none (e.g. lunch). */
  classPeriodId: z.string().nullable(),
  name: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  periodType: periodTypeSchema,
  isAcademic: z.boolean(),
  /** 1-based position in the day, by start time. */
  order: z.number().int(),
});
export type ShiftBellPeriodDto = z.infer<typeof shiftBellPeriodSchema>;

export const shiftBellSchema = z.object({
  /** Null when source is `class_periods`. */
  bellScheduleId: z.string().nullable(),
  name: z.string().nullable(),
  dayType: scheduleDayTypeSchema.nullable(),
  source: shiftBellSourceSchema,
  periods: z.array(shiftBellPeriodSchema),
});
export type ShiftBellDto = z.infer<typeof shiftBellSchema>;

export const shiftClassificationSchema = z.enum(['regular', 'exam_day', 'holiday', 'weekend', 'vacation']);
export type ShiftClassification = z.infer<typeof shiftClassificationSchema>;

/** GET /schools/:schoolId/shift-profile?date=YYYY-MM-DD */
export const shiftProfileResponseSchema = z.object({
  date: z.string(),
  classification: shiftClassificationSchema,
  isInstructionalDay: z.boolean(),
  dayOfWeek: z.string(),
  bellScheduleId: z.string().optional(),
  bellScheduleName: z.string().optional(),
  reason: z.string(),
  /** Null on a day with no classes (weekend, holiday, vacation, other non-instructional day). */
  bell: shiftBellSchema.nullable(),
  /** The `gradeLevel` asked for; `bell` is then that grade's bell. */
  gradeLevel: z.string().optional(),
  /** Without `gradeLevel`: the grades whose bell that day differs from `bell`, each with its bell. */
  gradeBells: z.array(z.object({ gradeLevels: z.array(z.string()), bell: shiftBellSchema })).optional(),
});
export type ShiftProfileResponseDto = z.infer<typeof shiftProfileResponseSchema>;

/** Most days one shift-profile range read answers (six weeks: a month view with its edges). */
export const SHIFT_PROFILE_RANGE_MAX_DAYS = 42;

/**
 * `GET /schools/:schoolId/shift-profile?from=&to=` (FE#1254): the profile of
 * each date in the range that falls inside one of the school's academic
 * years, in date order. Dates outside every year are left out.
 */
export const shiftProfileRangeResponseSchema = z.object({
  from: z.string(),
  to: z.string(),
  items: z.array(shiftProfileResponseSchema),
});
export type ShiftProfileRangeResponseDto = z.infer<typeof shiftProfileRangeResponseSchema>;

// ============================================
// Set Default Schedule Schema
// ============================================

export const setDefaultScheduleSchema = z.object({
  bellScheduleId: z.string().uuid(),
});

export type SetDefaultScheduleDto = z.infer<typeof setDefaultScheduleSchema>;

// ============================================
// Apply Bell-Schedule Preset Schema (C3.4 + C3.5)
// ============================================

/**
 * Apply an archetype-supplied bell-schedule preset to a school. Server
 * resolves the school's archetype, looks up `ARCHETYPE_BELL_PRESETS`,
 * and builds a new BellSchedule via the existing `createBellSchedule`
 * path. Operators can rename + edit periods afterward; the preset is a
 * defaults snapshot, not a contract.
 */
export const applyBellSchedulePresetSchema = z.object({
  /** Which preset to apply. `academic` is C3.4, `exam_day` is C3.5. */
  type: z.enum(['academic', 'exam_day']),

  /** Calendar date the preset takes effect from. Same shape as
   *  `createBellScheduleSchema.effectiveDate`. */
  effectiveDate: dateSchema,

  /** Optional cosmetic override of the preset's default name. */
  bellScheduleName: z.string().min(1).max(60).optional(),

  /** Optional end-date for the schedule's validity window. */
  endDate: dateSchema.optional(),

  /** If true, the created schedule is promoted to school default. */
  isDefault: z.boolean().default(false),

  /** #1749 — see `createBellScheduleSchema.confirmSupersede`. */
  confirmSupersede: z.boolean().optional(),
  /** #1727 — see `createBellScheduleSchema.confirmBackdatedSwap`. */
  confirmBackdatedSwap: z.boolean().optional(),
});

export type ApplyBellSchedulePresetDto = z.infer<typeof applyBellSchedulePresetSchema>;
