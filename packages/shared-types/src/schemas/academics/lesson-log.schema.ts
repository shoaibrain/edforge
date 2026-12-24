/**
 * #1779 — a classroom's lesson plan and syllabus-coverage log: lessons a
 * teacher plans for the classroom, each marked covered on the day it was taught.
 */
import { z } from 'zod';
import { dateSchema } from '../common';

export const LESSON_TITLE_MAX = 200;
export const LESSON_NOTES_MAX = 2000;
export const LESSONS_PER_SECTION_MAX = 500;
/** Classrooms on one page of the coverage read. */
export const LESSON_COVERAGE_PAGE_DEFAULT = 50;
export const LESSON_COVERAGE_PAGE_MAX = 200;
/** Active classrooms of one year the coverage read will order and page through. */
export const LESSON_COVERAGE_SECTIONS_MAX = 2000;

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

/*
 * #2389 — the lesson plan: the same lessons as planned topics of a classroom
 * (one course), in an explicit order, with a state derived on read, and the
 * school leaders' coverage summary across classrooms.
 */
export const reorderLessonPlanSchema = z.object({
  /** The `version` the plan was read at; 0 while the classroom has never been reordered. */
  version: z.number().int().min(0),
  /** Every lesson of the classroom, once each, in the new order. */
  lessonIds: z.array(z.string().uuid()).min(1).max(LESSONS_PER_SECTION_MAX),
});
export type ReorderLessonPlanDto = z.infer<typeof reorderLessonPlanSchema>;

/**
 * `taught`: it has a `coveredOn` date. `next`: the first untaught topic in order.
 * `slipped`: another untaught topic whose `plannedOn` is before today.
 * `planned`: any other untaught topic.
 */
export const lessonTopicStateSchema = z.enum(['taught', 'next', 'slipped', 'planned']);
export type LessonTopicState = z.infer<typeof lessonTopicStateSchema>;

export const lessonPlanTopicSchema = lessonResponseSchema.extend({
  state: lessonTopicStateSchema,
  /** Untaught and `plannedOn` before today; also true on the `next` topic when it is late. */
  slipped: z.boolean(),
});
export type LessonPlanTopicDto = z.infer<typeof lessonPlanTopicSchema>;

const lessonPlanCountsSchema = z.object({
  planned: z.number(),
  taught: z.number(),
  slipped: z.number(),
  lastTaughtOn: z.string().optional(),
});

export const lessonPlanSchema = z.object({
  sectionId: z.string(),
  courseId: z.string().optional(),
  courseName: z.string().optional(),
  /** Send back to reorder. */
  version: z.number(),
  /** Today in the school's time zone, the day `slipped` is judged against. */
  today: z.string(),
  nextLessonId: z.string().optional(),
  topics: z.array(lessonPlanTopicSchema),
  summary: lessonPlanCountsSchema,
});
export type LessonPlanDto = z.infer<typeof lessonPlanSchema>;

export const lessonCoverageQuerySchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  /** The previous page's `nextCursor`. */
  cursor: z.string().min(1).max(2000).optional(),
  limit: z.coerce.number().int().min(1).max(LESSON_COVERAGE_PAGE_MAX).default(LESSON_COVERAGE_PAGE_DEFAULT),
});
export type LessonCoverageQueryDto = z.infer<typeof lessonCoverageQuerySchema>;

/** Counts only: no teacher, no topic titles, no times of day. */
export const lessonCoverageSchema = z.object({
  schoolId: z.string(),
  academicYearId: z.string(),
  today: z.string(),
  sections: z.array(lessonPlanCountsSchema.extend({
    sectionId: z.string(),
    sectionNumber: z.string().optional(),
    sectionName: z.string().optional(),
    gradeLevel: z.string().optional(),
    courseId: z.string().optional(),
    courseName: z.string().optional(),
    /** The classroom holds more lessons than the cap; its counts cover the first ones read. */
    truncated: z.boolean().optional(),
  })),
  /** Present while more classrooms follow. */
  nextCursor: z.string().optional(),
});
export type LessonCoverageDto = z.infer<typeof lessonCoverageSchema>;
