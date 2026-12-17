/**
 * #1779 — the class daily diary: one note per classroom per school day,
 * written by a teacher of the classroom or a school leader, read by the
 * classroom's staff and the families of its students.
 */
import { z } from 'zod';
import { dateSchema } from '../common';

export const DIARY_NOTE_MAX = 2000;
export const DIARY_RANGE_MAX_DAYS = 31;

export const diaryQuerySchema = z.object({
  schoolId: z.string().uuid(),
  from: dateSchema,
  to: dateSchema,
}).refine((v) => v.to >= v.from, { message: 'to is on or after from', path: ['to'] });
export type DiaryQueryDto = z.infer<typeof diaryQuerySchema>;

export const diarySchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type DiarySchoolQueryDto = z.infer<typeof diarySchoolQuerySchema>;

export const saveDiaryEntrySchema = z.object({
  note: z.string().trim().min(1).max(DIARY_NOTE_MAX),
  homework: z.string().trim().min(1).max(DIARY_NOTE_MAX).nullable().optional(),
  /** The version read, for an edit; left out when writing a new day. */
  version: z.number().int().min(1).optional(),
});
export type SaveDiaryEntryDto = z.infer<typeof saveDiaryEntrySchema>;

export const diaryEntryResponseSchema = z.object({
  sectionId: z.string(),
  date: z.string(),
  note: z.string(),
  homework: z.string().optional(),
  updatedAt: z.string(),
  updatedBy: z.string(),
  version: z.number(),
});
export type DiaryEntryResponseDto = z.infer<typeof diaryEntryResponseSchema>;

export const diaryListSchema = z.object({ items: z.array(diaryEntryResponseSchema) });
export type DiaryListDto = z.infer<typeof diaryListSchema>;
