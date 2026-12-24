import { z } from 'zod';

export const copyCourseOfferingsSchema = z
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

export type CopyCourseOfferingsDto = z.infer<typeof copyCourseOfferingsSchema>;

export type CopyOfferingSkipReason =
  | 'ALREADY_OFFERED'
  | 'COURSE_NOT_FOUND'
  | 'COURSE_INACTIVE'
  | 'COURSE_ARCHIVED'
  | 'COURSE_OTHER_YEAR';

export interface CopiedCourseOfferingDto {
  sourceCourseOfferingId: string;
  /** Absent on a dry run. */
  courseOfferingId?: string;
  courseId: string;
  courseCode?: string;
  courseName?: string;
  localCourseCode?: string;
  localCourseTitle?: string;
}

export interface CopyCourseOfferingsResponseDto {
  dryRun: boolean;
  fromSessionId: string;
  toSessionId: string;
  gradeLevel: string;
  created: CopiedCourseOfferingDto[];
  skipped: Array<{
    sourceCourseOfferingId: string;
    courseId: string;
    courseCode?: string;
    reason: CopyOfferingSkipReason;
  }>;
}
