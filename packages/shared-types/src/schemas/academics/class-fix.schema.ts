import { z } from 'zod';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** POST /academics/schools/{schoolId}/students/{studentId}/class-move */
export const classMoveSchema = z.object({
  requestId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  fromSectionId: z.string().uuid(),
  toSectionId: z.string().uuid(),
  /** First day in the new class; default the next school day. */
  effectiveDate: day.optional(),
}).strict();
export type ClassMoveDto = z.infer<typeof classMoveSchema>;

export interface ClassMoveResult {
  effectiveDate: string;
  /** Classrooms the student left. */
  ended: string[];
  /** Classrooms the student joined. */
  joined: string[];
}

/** POST /academics/schools/{schoolId}/students/{studentId}/grade-correction */
export const gradeCorrectionSchema = z.object({
  requestId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  gradeLevel: z.string().trim().min(1).max(20),
  /** The grade the screen showed; the write is refused if it has changed. */
  expectedGradeLevel: z.string().trim().min(1).max(20),
}).strict();
export type GradeCorrectionDto = z.infer<typeof gradeCorrectionSchema>;

export interface GradeCorrectionResult {
  gradeLevel: string;
  previousGradeLevel: string;
}
