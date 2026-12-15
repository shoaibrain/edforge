import { z } from 'zod';

/**
 * ACAD-10.B03 — owner-approved academic repairs. Every repair answers a dry
 * run unless the body says `apply: true` with `confirm: true`; an apply runs
 * only on tenants tagged `internal-dev` or `internal-dev-rehearsal`, changes
 * only rows the current plan still names (and, for drops and merges, only the
 * `items` the owner chose from a dry run), and writes its audit rows with the
 * change. A second apply finds nothing left to do.
 */
const applyFields = {
  schoolId: z.string().uuid(),
  apply: z.boolean().optional(),
  confirm: z.boolean().optional(),
};

export const repairSectionCountersSchema = z.object({ ...applyFields, sectionIds: z.array(z.string().min(1)).min(1).max(500).optional() });
export type RepairSectionCountersDto = z.infer<typeof repairSectionCountersSchema>;

export const repairGradeMismatchSchema = z.object({
  ...applyFields,
  academicYearId: z.string().min(1).optional(),
  items: z.array(z.object({ sectionId: z.string().min(1), studentId: z.string().min(1) })).min(1).max(200).optional(),
});
export type RepairGradeMismatchDto = z.infer<typeof repairGradeMismatchSchema>;

export const repairDuplicatesSchema = z.object({
  ...applyFields,
  items: z.array(z.object({ survivorStudentId: z.string().uuid(), duplicateStudentId: z.string().uuid() })).min(1).max(50).optional(),
  reason: z.string().min(1).max(500).optional(),
});
export type RepairDuplicatesDto = z.infer<typeof repairDuplicatesSchema>;

export const repairExamScoreStudentsSchema = z.object({ ...applyFields, examScoreIds: z.array(z.string().min(1)).min(1).max(500).optional() });
export type RepairExamScoreStudentsDto = z.infer<typeof repairExamScoreStudentsSchema>;

// B10 — score rows sharing one (examCourseId, enrollmentId): the newest stays, the rest are tombstoned.
export const repairExamScoreDuplicatesSchema = z.object({ ...applyFields, examId: z.string().uuid().optional() });
export type RepairExamScoreDuplicatesDto = z.infer<typeof repairExamScoreDuplicatesSchema>;

// #1666 — a taken marker rebuilt from the saved marks of the classroom-days in a window of at most 31 days.
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const repairTakenMarkersSchema = z.object({ ...applyFields, from: isoDay, to: isoDay });
export type RepairTakenMarkersDto = z.infer<typeof repairTakenMarkersSchema>;

export const academicRepairKindSchema = z.enum(['section-counters', 'grade-mismatch', 'duplicates', 'exam-score-students', 'exam-score-duplicates', 'taken-markers']);

export const academicRepairItemSchema = z.object({
  /** What the item names: a classroom, a membership, a pair of records or a score. */
  key: z.record(z.string()),
  /** The stored value and the repaired (or expected) one: a counter, a grade against the course grades, a match's confidence and reasons, a student id. */
  from: z.unknown().optional(),
  to: z.unknown().optional(),
  status: z.enum(['planned', 'applied', 'skipped']),
  /** Why an item was skipped: `not_chosen`, `not_planned` (no longer drifted), `changed` (moved meanwhile) or the refusal code. */
  reason: z.string().optional(),
});

export const academicRepairResultSchema = z.object({
  repair: academicRepairKindSchema,
  schoolId: z.string(),
  dryRun: z.boolean(),
  items: z.array(academicRepairItemSchema),
  /** Rows the repair found but cannot fix (e.g. a score whose enrollment is gone). */
  unresolved: z.number().int().nonnegative(),
  counts: z.object({ planned: z.number().int(), applied: z.number().int(), skipped: z.number().int() }),
});
export type AcademicRepairResultDto = z.infer<typeof academicRepairResultSchema>;
