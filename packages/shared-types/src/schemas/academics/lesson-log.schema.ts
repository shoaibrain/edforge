/**
 * #1779 — a classroom's lesson plan and syllabus-coverage log: lessons a
 * teacher plans for the classroom, each marked covered on the day it was taught.
 */
import { z } from 'zod';
import { dateSchema } from '../common';

export const LESSON_TITLE_MAX = 200;
export const LESSON_NOTES_MAX = 2000;
export const LESSONS_PER_SECTION_MAX = 500;

export const lessonSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type LessonSchoolQueryDto = z.infer<typeof lessonSchoolQuerySchema>;

export const createLessonSchema = z.object({
  title: z.string().trim().min(1).max(LESSON_TITLE_MAX),
  unit: z.string().trim().min(1).max(LESSON_TITLE_MAX).optional(),
  plannedOn: dateSchema.optional(),
  notes: z.string().trim().min(1).max(LESSON_NOTES_MAX).optional(),
  /** Set when logging a lesson already taught. */
  coveredOn: dateSchema.optional(),
});
export type CreateLessonDto = z.infer<typeof createLessonSchema>;

export const updateLessonSchema = z.object({
  version: z.number().int().min(1),
  title: z.string().trim().min(1).max(LESSON_TITLE_MAX).optional(),
  unit: z.string().trim().min(1).max(LESSON_TITLE_MAX).nullable().optional(),
  plannedOn: dateSchema.nullable().optional(),
  notes: z.string().trim().min(1).max(LESSON_NOTES_MAX).nullable().optional(),
  /** A date marks it covered; null marks it not covered. */
  coveredOn: dateSchema.nullable().optional(),
});
export type UpdateLessonDto = z.infer<typeof updateLessonSchema>;

export const lessonResponseSchema = z.object({
  lessonId: z.string(),
  sectionId: z.string(),
  title: z.string(),
  unit: z.string().optional(),
  plannedOn: z.string().optional(),
  notes: z.string().optional(),
  coveredOn: z.string().optional(),
  coveredBy: z.string().optional(),
  updatedAt: z.string(),
  version: z.number(),
});
export type LessonResponseDto = z.infer<typeof lessonResponseSchema>;

export const lessonListSchema = z.object({
  items: z.array(lessonResponseSchema),
  /** All lessons, those covered, and those planned for a day before today and not yet covered. */
  coverage: z.object({ total: z.number(), covered: z.number(), overdue: z.number() }),
});
export type LessonListDto = z.infer<typeof lessonListSchema>;
