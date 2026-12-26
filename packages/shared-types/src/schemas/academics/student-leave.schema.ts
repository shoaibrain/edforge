/**
 * #1778 — leave a guardian asks for their child (sick, family, travel),
 * reviewed by the school. Dates are AD calendar days, whole days only.
 * An approved request does not write attendance: the register shows it and
 * the teacher marks the day excused.
 */
import { z } from 'zod';
import { dateSchema, isoDateSchema } from '../common';

export const STUDENT_LEAVE_MAX_DAYS = 31;

export const STUDENT_LEAVE_CATEGORIES = ['sick', 'family', 'travel', 'other'] as const;
export const studentLeaveCategorySchema = z.enum(STUDENT_LEAVE_CATEGORIES);
export type StudentLeaveCategory = z.infer<typeof studentLeaveCategorySchema>;

export const STUDENT_LEAVE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export const studentLeaveStatusSchema = z.enum(STUDENT_LEAVE_STATUSES);
export type StudentLeaveStatus = z.infer<typeof studentLeaveStatusSchema>;

export const studentLeaveSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type StudentLeaveSchoolQueryDto = z.infer<typeof studentLeaveSchoolQuerySchema>;

export const createStudentLeaveSchema = z.object({
  fromDate: dateSchema,
  toDate: dateSchema,
  category: studentLeaveCategorySchema,
  reason: z.string().trim().min(1).max(500),
}).refine((v) => v.toDate >= v.fromDate, { message: 'toDate is on or after fromDate', path: ['toDate'] });
export type CreateStudentLeaveDto = z.infer<typeof createStudentLeaveSchema>;

export const updateStudentLeaveSchema = z.object({
  action: z.enum(['approve', 'reject', 'cancel']),
  note: z.string().trim().min(1).max(500).optional(),
  /** The version the caller read; a stale one is 409. */
  version: z.number().int().positive(),
});
export type UpdateStudentLeaveDto = z.infer<typeof updateStudentLeaveSchema>;

/** The school's review queue: requests whose days overlap `from`..`to`. */
export const studentLeaveQueueQuerySchema = z.object({
  schoolId: z.string().uuid(),
  status: studentLeaveStatusSchema.optional(),
  from: dateSchema.optional(),
  to: dateSchema.optional(),
}).refine((v) => !v.from || !v.to || v.to >= v.from, { message: 'to is on or after from', path: ['to'] });
export type StudentLeaveQueueQueryDto = z.infer<typeof studentLeaveQueueQuerySchema>;

export const studentLeaveResponseSchema = z.object({
  leaveId: z.string().uuid(),
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
  /** #2696 — on the school queue, while `acadLeaveSheetReads` is on. */
  studentName: z.string().optional(),
  gradeLevel: z.string().optional(),
  sectionLetter: z.string().optional(),
  fromDate: dateSchema,
  toDate: dateSchema,
  days: z.number().int().positive(),
  category: studentLeaveCategorySchema,
  /** Only for the family and the deciders (principal, vice principal, the class teacher). */
  reason: z.string().optional(),
  status: studentLeaveStatusSchema,
  /** `guardian` when a guardian asked, `school` when staff recorded it for them. */
  requestedVia: z.enum(['guardian', 'school']),
  requestedBy: z.string(),
  requestedAt: isoDateSchema,
  decidedBy: z.string().optional(),
  decidedAt: isoDateSchema.optional(),
  decisionNote: z.string().optional(),
  cancelledBy: z.string().optional(),
  cancelledAt: isoDateSchema.optional(),
  version: z.number().int(),
});
export type StudentLeaveResponseDto = z.infer<typeof studentLeaveResponseSchema>;

export const studentLeaveListSchema = z.object({
  items: z.array(studentLeaveResponseSchema),
  /** True when the queue read stopped at its page cap; narrow the dates. */
  partial: z.boolean().optional(),
  /** On the per-student list, to a guardian only; absent when the school has it off or no one teacher is the homeroom teacher. */
  homeroomTeacherName: z.string().optional(),
});
export type StudentLeaveListDto = z.infer<typeof studentLeaveListSchema>;
