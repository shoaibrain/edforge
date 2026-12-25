import { z } from 'zod';

/** Flag `acadScoreSharing`: a gradebook assignment a teacher has shared with its classroom's students and their families. */
export const scoreShareSchema = z.object({
  sectionId: z.string(),
  assignmentId: z.string(),
  sharedAt: z.string(),
});
export type ScoreShareDto = z.infer<typeof scoreShareSchema>;

export interface ScoreShareListDto {
  items: ScoreShareDto[];
}

/** One shared score of one student. Teacher comments are not included. */
export const sharedScoreSchema = scoreShareSchema.extend({
  courseId: z.string(),
  courseName: z.string().optional(),
  termId: z.string(),
  name: z.string(),
  /** When it was scored, else when it was due. */
  date: z.string().optional(),
  earnedPoints: z.number().optional(),
  possiblePoints: z.number(),
  percentage: z.number().optional(),
  isMissing: z.literal(true).optional(),
  isExcused: z.literal(true).optional(),
});
export type SharedScoreDto = z.infer<typeof sharedScoreSchema>;

export interface SharedScoreListDto {
  items: SharedScoreDto[];
}
