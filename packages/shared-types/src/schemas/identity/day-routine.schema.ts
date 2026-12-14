import { z } from 'zod';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24-hour');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export const DAY_ROUTINE_BLOCK_KINDS = ['wake', 'prayer', 'study', 'meal', 'rest', 'games', 'school', 'sleep', 'other'] as const;

/** A block may cross midnight (20:00-05:00); a zero-length block is refused. */
export const dayRoutineBlockSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    startTime: hhmm,
    endTime: hhmm,
    kind: z.enum(DAY_ROUTINE_BLOCK_KINDS).default('other'),
  })
  .refine((b) => b.startTime !== b.endTime, { message: 'A block cannot start and end at the same time', path: ['endTime'] });
export type DayRoutineBlockDto = z.infer<typeof dayRoutineBlockSchema>;

const dayRoutineFields = {
  name: z.string().trim().min(1).max(80),
  scope: z.enum(['hostel', 'school']).default('hostel'),
  gradeLevels: z.array(z.string().trim().min(1).max(20)).max(30).optional(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  effectiveDate: isoDate,
  endDate: isoDate.optional(),
  blocks: z.array(dayRoutineBlockSchema).min(1).max(40),
};

const endsAfterStart = (v: { effectiveDate?: string; endDate?: string }) => !v.endDate || !v.effectiveDate || v.endDate >= v.effectiveDate;

export const createDayRoutineSchema = z
  .object(dayRoutineFields)
  .refine(endsAfterStart, { message: 'endDate must not be before effectiveDate', path: ['endDate'] });
export type CreateDayRoutineDto = z.infer<typeof createDayRoutineSchema>;

export const updateDayRoutineSchema = z
  .object({ ...dayRoutineFields, endDate: isoDate.nullable().optional() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });
export type UpdateDayRoutineDto = z.infer<typeof updateDayRoutineSchema>;

export const dayRoutineListQuerySchema = z.object({
  date: isoDate.optional(),
  gradeLevel: z.string().trim().min(1).max(20).optional(),
  scope: z.enum(['hostel', 'school']).optional(),
});
export type DayRoutineListQueryDto = z.infer<typeof dayRoutineListQuerySchema>;

export const dayRoutineResponseSchema = z.object({
  routineId: z.string(),
  schoolId: z.string(),
  ...dayRoutineFields,
  gradeLevels: z.array(z.string()).optional(),
  weekdays: z.array(z.number().int().min(0).max(6)).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DayRoutineResponseDto = z.infer<typeof dayRoutineResponseSchema>;

export const dayRoutineListResponseSchema = z.object({ items: z.array(dayRoutineResponseSchema) });
export type DayRoutineListResponseDto = z.infer<typeof dayRoutineListResponseSchema>;
