/**
 * Year rollover: offer a grade's courses again in another session (#2382).
 * POST /academics/course-offerings/copy, behind `acadRolloverOfferings`.
 */
import { z } from 'zod';

export const courseOfferingCopyRequestSchema = z
  .object({
    schoolId: z.string().uuid(),
    fromSessionId: z.string().uuid(),
    toSessionId: z.string().uuid(),
    gradeLevel: z.string().min(1).max(20),
    dryRun: z.boolean().default(true),
  })
  .strict()
  .refine((d) => d.fromSessionId !== d.toSessionId, {
    message: 'fromSessionId and toSessionId must differ',
    path: ['toSessionId'],
  });
/** What a caller sends: `dryRun` may be left out and is then true. */
export type CourseOfferingCopyRequest = z.input<typeof courseOfferingCopyRequestSchema>;

export const courseOfferingCopySkipReasonSchema = z.enum([
  'ALREADY_OFFERED',
  'COURSE_NOT_FOUND',
  'COURSE_INACTIVE',
  'COURSE_ARCHIVED',
  'COURSE_OTHER_YEAR',
]);
export type CourseOfferingCopySkipReason = z.infer<typeof courseOfferingCopySkipReasonSchema>;

export const courseOfferingCopiedSchema = z.object({
  sourceCourseOfferingId: z.string(),
  /** Absent on a dry run. */
  courseOfferingId: z.string().optional(),
  courseId: z.string(),
  courseCode: z.string().optional(),
  courseName: z.string().optional(),
  localCourseCode: z.string().optional(),
  localCourseTitle: z.string().optional(),
});
export type CourseOfferingCopied = z.infer<typeof courseOfferingCopiedSchema>;

export const courseOfferingCopySkippedSchema = z.object({
  sourceCourseOfferingId: z.string(),
  courseId: z.string(),
  courseCode: z.string().optional(),
  reason: courseOfferingCopySkipReasonSchema,
});
export type CourseOfferingCopySkipped = z.infer<typeof courseOfferingCopySkippedSchema>;

export const courseOfferingCopyResponseSchema = z.object({
  dryRun: z.boolean(),
  fromSessionId: z.string(),
  toSessionId: z.string(),
  gradeLevel: z.string(),
  created: z.array(courseOfferingCopiedSchema),
  skipped: z.array(courseOfferingCopySkippedSchema),
});
export type CourseOfferingCopyResponse = z.infer<typeof courseOfferingCopyResponseSchema>;
