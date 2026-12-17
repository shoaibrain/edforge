/**
 * #1944 — the year rollover run (ROLL-1/2/4): plan, start, resume, report a
 * step run by another service, and undo. Routes
 * `/schools/{schoolId}/academic-years/{yearId}/rollover/*`, behind the
 * identity flag `acadYearRollover`.
 */
import { z } from 'zod';
import { rolloverAcademicYearResponseSchema } from './academic-year.schema';

export const ROLLOVER_STEPS = ['year', 'holidays', 'sections', 'fees', 'promotion', 'dues'] as const;
export type RolloverStep = (typeof ROLLOVER_STEPS)[number];

/** Steps the identity service runs itself, in this order. */
export const ROLLOVER_SERVER_STEPS = ['year', 'holidays'] as const satisfies readonly RolloverStep[];
export type RolloverServerStep = (typeof ROLLOVER_SERVER_STEPS)[number];

/** Steps another service runs; the Start screen reports their outcome. */
export const ROLLOVER_REPORTED_STEPS = ['sections', 'fees', 'promotion', 'dues'] as const satisfies readonly RolloverStep[];
export type RolloverReportedStep = (typeof ROLLOVER_REPORTED_STEPS)[number];

/** Promotion is write-once and dues are money: once either ran, the run cannot be undone. */
export const ROLLOVER_NOT_UNDOABLE_STEPS: readonly RolloverStep[] = ['promotion', 'dues'];

/** Steps the Start screen undoes through their own service before it asks for the run undo. */
export const ROLLOVER_CLIENT_UNDONE_STEPS: readonly RolloverReportedStep[] = ['sections', 'fees'];

export const ROLLOVER_STEP_OWNER: Record<RolloverStep, 'identity' | 'academics' | 'finance'> = {
  year: 'identity',
  holidays: 'identity',
  sections: 'academics',
  fees: 'finance',
  promotion: 'academics',
  dues: 'finance',
};

export const ROLLOVER_STEP_STATUSES = ['pending', 'running', 'done', 'failed', 'skipped', 'undone'] as const;
export type RolloverStepStatus = (typeof ROLLOVER_STEP_STATUSES)[number];
export const ROLLOVER_RUN_STATUSES = ['running', 'partial', 'failed', 'done', 'undone'] as const;
export type RolloverRunStatus = (typeof ROLLOVER_RUN_STATUSES)[number];

const holidaysSchema = z.object({
  archetype: z.string().min(2).max(20),
  region: z.string().min(2).max(10).optional(),
}).strict();

export const startRolloverRunSchema = z.object({
  name: z.string().min(4).max(20).optional(),
  shortName: z.string().max(10).optional(),
  calendarSystem: z.enum(['bikram_sambat', 'gregorian']).optional(),
  copyBellSchedules: z.boolean().optional(),
  holidays: holidaysSchema.optional(),
  /** The school was told to pause data entry before the run. */
  entryPausedConfirmed: z.literal(true),
  snapshotRef: z.string().min(1).max(200).optional(),
}).strict();
export type StartRolloverRunDto = z.infer<typeof startRolloverRunSchema>;

export const reportRolloverStepSchema = z.object({
  status: z.enum(['done', 'failed', 'skipped', 'undone']),
  counts: z.record(z.string().max(40), z.number().int().min(0)).optional()
    .refine((c) => !c || Object.keys(c).length <= 20, { message: 'At most 20 counts' }),
  created: z.array(z.string().min(1).max(100)).max(1000).optional(),
  note: z.string().max(500).optional(),
}).strict();
export type ReportRolloverStepDto = z.infer<typeof reportRolloverStepSchema>;

export const reportedRolloverStepSchema = z.enum(ROLLOVER_REPORTED_STEPS);

export const undoRolloverRunSchema = z.object({ confirm: z.literal(true) }).strict();
export type UndoRolloverRunDto = z.infer<typeof undoRolloverRunSchema>;

export const rolloverPlanQuerySchema = holidaysSchema.partial().strict();

export const rolloverStepStateSchema = z.object({
  status: z.enum(ROLLOVER_STEP_STATUSES),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  counts: z.record(z.number()).optional(),
  /** Ids the step reported as created (reported steps only). */
  created: z.array(z.string()).optional(),
  note: z.string().optional(),
  updatedBy: z.string().optional(),
});
export type RolloverStepState = z.infer<typeof rolloverStepStateSchema>;

export const rolloverRunOptionsSchema = z.object({
  name: z.string().optional(),
  shortName: z.string().optional(),
  calendarSystem: z.enum(['bikram_sambat', 'gregorian']).optional(),
  copyBellSchedules: z.boolean().optional(),
  /** Seed holidays to add to the new year; absent means the holidays step is skipped. */
  holidays: z.object({ archetype: z.string(), region: z.string().optional() }).optional(),
});
export type RolloverRunOptions = z.infer<typeof rolloverRunOptionsSchema>;

const rolloverRowsSchema = z.object({
  termIds: z.array(z.string()),
  bellScheduleIds: z.array(z.string()),
  blockIds: z.array(z.string()),
});

export const rolloverRunResponseSchema = z.object({
  runId: z.string(),
  schoolId: z.string(),
  sourceYearId: z.string(),
  targetYearId: z.string().optional(),
  targetBsYear: z.number().int().optional(),
  status: z.enum(ROLLOVER_RUN_STATUSES),
  options: rolloverRunOptionsSchema,
  entryPausedConfirmed: z.literal(true),
  snapshotRef: z.string().optional(),
  steps: z.record(z.enum(ROLLOVER_STEPS), rolloverStepStateSchema),
  /** What existed in the target year before the run; the undo never touches it. */
  preexisting: rolloverRowsSchema.extend({ yearExisted: z.boolean() }),
  /** What this run created; the undo reverses exactly these rows. */
  created: rolloverRowsSchema.extend({ yearId: z.string().optional() }),
  undoUntil: z.string(),
  undoneAt: z.string().optional(),
  undoneBy: z.string().optional(),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  updatedBy: z.string(),
  version: z.number().int(),
});
export type RolloverRunResponseDto = z.infer<typeof rolloverRunResponseSchema>;

export const rolloverRunListResponseSchema = z.object({ items: z.array(rolloverRunResponseSchema) });

/** One reason an undo was refused (the 409 body lists them). */
export const rolloverUndoRefusalSchema = z.object({
  code: z.string(),
  message: z.string(),
  ids: z.array(z.string()).optional(),
});
export type RolloverUndoRefusal = z.infer<typeof rolloverUndoRefusalSchema>;

export const rolloverPlanResponseSchema = z.object({
  sourceYearId: z.string(),
  year: rolloverAcademicYearResponseSchema,
  holidays: z.object({
    requested: z.boolean(),
    seedFound: z.boolean(),
    appliedFallback: z.string().optional(),
    seedId: z.string().optional(),
    seedStatus: z.string().optional(),
    inYear: z.number().int(),
    alreadyInYear: z.number().int(),
    toCreate: z.number().int(),
  }),
  openRun: z.object({ runId: z.string(), status: z.string() }).nullable(),
  steps: z.array(z.object({
    step: z.enum(ROLLOVER_STEPS),
    owner: z.enum(['identity', 'academics', 'finance']),
    undoable: z.boolean(),
    runBy: z.enum(['server', 'client']),
    preview: z.string().nullable(),
  })),
});
export type RolloverPlanResponse = z.infer<typeof rolloverPlanResponseSchema>;
