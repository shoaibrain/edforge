/**
 * #1779 — parent-teacher meetings: the school sets a meeting day, teachers
 * open time slots, guardians book one per teacher for their child, and the
 * teacher records the outcome and minutes.
 */
import { z } from 'zod';
import { dateSchema, isoDateSchema } from '../common';

export const PTM_STATUSES = ['draft', 'open', 'closed'] as const;
export const ptmStatusSchema = z.enum(PTM_STATUSES);
export type PtmStatus = z.infer<typeof ptmStatusSchema>;

export const PTM_OUTCOMES = ['attended', 'no_show'] as const;
export const ptmOutcomeSchema = z.enum(PTM_OUTCOMES);
export type PtmOutcome = z.infer<typeof ptmOutcomeSchema>;

/** One call opens at most this many slots. */
export const PTM_MAX_SLOTS_PER_CALL = 48;

/** A user id as it appears in keys: no `#` or `~`. */
const userIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'A user id');
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24-hour');
const gradeLevelsSchema = z.array(z.string().trim().min(1).max(20)).min(1).max(30);
const sectionIdsSchema = z.array(z.string().uuid()).min(1).max(50);

export const ptmSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type PtmSchoolQueryDto = z.infer<typeof ptmSchoolQuerySchema>;

export const ptmListQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Meetings on or after this day; 90 days back by default. */
  from: dateSchema.optional(),
});
export type PtmListQueryDto = z.infer<typeof ptmListQuerySchema>;

export const createPtmSchema = z.object({
  title: z.string().trim().min(1).max(150),
  date: dateSchema,
  notes: z.string().trim().min(1).max(2000).optional(),
  /** Families only in these grades may book; staff always see the meeting. */
  gradeLevels: gradeLevelsSchema.optional(),
  /** Families only of students in these classrooms may book. */
  sectionIds: sectionIdsSchema.optional(),
  /** False keeps it a draft that families do not see. */
  open: z.boolean().default(true),
});
export type CreatePtmDto = z.infer<typeof createPtmSchema>;

export const updatePtmSchema = z.object({
  title: z.string().trim().min(1).max(150).optional(),
  date: dateSchema.optional(),
  notes: z.string().trim().min(1).max(2000).nullable().optional(),
  gradeLevels: gradeLevelsSchema.nullable().optional(),
  sectionIds: sectionIdsSchema.nullable().optional(),
  /** open: families can see and book; close: no new bookings. */
  action: z.enum(['open', 'close']).optional(),
  version: z.number().int().positive(),
});
export type UpdatePtmDto = z.infer<typeof updatePtmSchema>;

export const ptmResponseSchema = z.object({
  ptmId: z.string().uuid(),
  schoolId: z.string().uuid(),
  title: z.string(),
  date: dateSchema,
  notes: z.string().optional(),
  gradeLevels: z.array(z.string()).optional(),
  sectionIds: z.array(z.string()).optional(),
  status: ptmStatusSchema,
  createdBy: z.string(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  version: z.number().int(),
});
export type PtmResponseDto = z.infer<typeof ptmResponseSchema>;

export const ptmListSchema = z.object({ items: z.array(ptmResponseSchema), partial: z.boolean().optional() });
export type PtmListDto = z.infer<typeof ptmListSchema>;

export const createPtmSlotsSchema = z.object({
  /** The teacher the slots are for; the caller when left out. Managers may open slots for anyone. */
  teacherUserId: userIdSchema.optional(),
  /** The teacher's staff record; a manager opening slots for a teacher whose login it cannot read names it. */
  teacherStaffId: z.string().uuid().optional(),
  from: timeSchema,
  to: timeSchema,
  slotMinutes: z.number().int().min(5).max(60),
  location: z.string().trim().min(1).max(100).optional(),
}).refine((v) => v.to > v.from, { message: 'to is after from', path: ['to'] });
export type CreatePtmSlotsDto = z.infer<typeof createPtmSlotsSchema>;

export const ptmSlotsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  teacherUserId: userIdSchema.optional(),
});
export type PtmSlotsQueryDto = z.infer<typeof ptmSlotsQuerySchema>;

export const bookPtmSlotSchema = z.object({ studentId: z.string().uuid() });
export type BookPtmSlotDto = z.infer<typeof bookPtmSlotSchema>;

export const updatePtmSlotSchema = z.object({
  outcome: ptmOutcomeSchema.nullable().optional(),
  minutes: z.string().trim().min(1).max(2000).nullable().optional(),
  location: z.string().trim().min(1).max(100).nullable().optional(),
  version: z.number().int().positive(),
});
export type UpdatePtmSlotDto = z.infer<typeof updatePtmSlotSchema>;

export const ptmSlotResponseSchema = z.object({
  /** `{teacherUserId}~{HHMM}`. */
  slotId: z.string(),
  ptmId: z.string().uuid(),
  teacherUserId: z.string(),
  startTime: timeSchema,
  endTime: timeSchema,
  location: z.string().optional(),
  booked: z.boolean(),
  /** Shown to the school and to the booking child's own guardians. */
  bookedStudentId: z.string().optional(),
  bookedAt: isoDateSchema.optional(),
  /** Staff only. */
  outcome: ptmOutcomeSchema.optional(),
  minutes: z.string().optional(),
  version: z.number().int(),
});
export type PtmSlotResponseDto = z.infer<typeof ptmSlotResponseSchema>;

export const ptmSlotListSchema = z.object({ items: z.array(ptmSlotResponseSchema) });
export type PtmSlotListDto = z.infer<typeof ptmSlotListSchema>;
