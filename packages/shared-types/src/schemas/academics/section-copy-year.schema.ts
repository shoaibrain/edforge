/**
 * Year rollover: copy a year's classrooms into the next year (#1944).
 * POST /academics/sections?mode=copy-year and ?mode=copy-year-undo.
 */
import { z } from 'zod';

export const copyYearSchema = z.object({
  schoolId: z.string().uuid(),
  fromYearId: z.string().uuid(),
  toYearId: z.string().uuid(),
  dryRun: z.boolean().default(true),
  sections: z.array(z.object({
    sourceSectionId: z.string().uuid(),
    keepTeacher: z.boolean().default(false),
  }).strict()).max(300).optional(),
}).strict().refine((d) => d.fromYearId !== d.toYearId, { message: 'fromYearId and toYearId must differ', path: ['toYearId'] })
  .refine((d) => d.dryRun || (d.sections?.length ?? 0) > 0, { message: 'sections is required unless dryRun', path: ['sections'] });
export type CopyYearDto = z.infer<typeof copyYearSchema>;

export const copyYearUndoSchema = z.object({
  schoolId: z.string().uuid(),
  toYearId: z.string().uuid(),
  sectionIds: z.array(z.string().uuid()).min(1).max(300),
}).strict();
export type CopyYearUndoDto = z.infer<typeof copyYearUndoSchema>;

export const copyYearProposalItemSchema = z.object({
  sourceSectionId: z.string(),
  courseId: z.string(),
  courseName: z.string().optional(),
  gradeLevel: z.string().optional(),
  sectionNumber: z.string(),
  sectionName: z.string().optional(),
  maxEnrollment: z.number(),
  sourceStatus: z.enum(['open', 'closed']),
  teacherId: z.string().optional(),
  teacherName: z.string().optional(),
  action: z.enum(['create', 'exists']),
  existingSectionId: z.string().optional(),
});
export type CopyYearProposalItem = z.infer<typeof copyYearProposalItemSchema>;

const copyYearFailureSchema = z.object({ code: z.string(), message: z.string() });

export const copyYearResultSchema = z.object({
  dryRun: z.boolean(),
  fromYearId: z.string(),
  toYearId: z.string(),
  proposal: z.array(copyYearProposalItemSchema).optional(),
  created: z.array(z.object({ sourceSectionId: z.string(), sectionId: z.string(), keptTeacher: z.boolean() })),
  existing: z.array(z.object({ sourceSectionId: z.string(), sectionId: z.string() })),
  failed: z.array(copyYearFailureSchema.extend({ sourceSectionId: z.string() })),
  /** Picked classrooms not reached within one call; send them again. */
  remaining: z.array(z.string()),
});
export type CopyYearResult = z.infer<typeof copyYearResultSchema>;

export const copyYearUndoResultSchema = z.object({
  retired: z.array(z.string()),
  refused: z.array(copyYearFailureSchema.extend({ sectionId: z.string() })),
});
export type CopyYearUndoResult = z.infer<typeof copyYearUndoResultSchema>;
