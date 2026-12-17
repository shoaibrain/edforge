/**
 * Request bodies for the rollover run routes (#1944 ROLL-1/2/4). Local to the
 * identity service until the next shared-types bump folds them in (DR-017).
 */
import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { REPORTED_STEPS } from './rollover-run.entity';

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
  /** The school was told to pause data entry before the run (plan doc ROLL-2). */
  entryPausedConfirmed: z.literal(true),
  snapshotRef: z.string().min(1).max(200).optional(),
}).strict();
export type StartRolloverRunDto = z.infer<typeof startRolloverRunSchema>;
export class StartRolloverRunDtoZ extends createZodDto(startRolloverRunSchema) {}

export const reportRolloverStepSchema = z.object({
  status: z.enum(['done', 'failed', 'skipped', 'undone']),
  counts: z.record(z.string().max(40), z.number().int().min(0)).optional()
    .refine((c) => !c || Object.keys(c).length <= 20, { message: 'At most 20 counts' }),
  created: z.array(z.string().min(1).max(100)).max(1000).optional(),
  note: z.string().max(500).optional(),
}).strict();
export type ReportRolloverStepDto = z.infer<typeof reportRolloverStepSchema>;
export class ReportRolloverStepDtoZ extends createZodDto(reportRolloverStepSchema) {}

export const reportedStepSchema = z.enum(REPORTED_STEPS);

export const undoRolloverRunSchema = z.object({ confirm: z.literal(true) }).strict();
export class UndoRolloverRunDtoZ extends createZodDto(undoRolloverRunSchema) {}

export const rolloverPlanQuerySchema = holidaysSchema.partial().strict();
