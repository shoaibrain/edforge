/**
 * #2393 — `GET /academics/attendance/follow-ups`: students with school-day
 * absences that carry no reason, note or leave, for the counselor's list.
 */
import { z } from 'zod';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export const attendanceFollowUpItemSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  gradeLevel: z.string().optional(),
  reason: z.literal('absent_no_note'),
  absentDates: z.array(isoDay),
  since: isoDay.nullable(),
  absentToday: z.boolean(),
});
export type AttendanceFollowUpItem = z.infer<typeof attendanceFollowUpItemSchema>;

export const attendanceFollowUpsResponseSchema = z.object({
  schoolId: z.string(),
  date: isoDay,
  schoolDays: z.array(isoDay),
  items: z.array(attendanceFollowUpItemSchema),
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  lastEvaluatedKey: z.string().optional(),
  partial: z.literal(true).optional(),
  sources: z.object({
    absences: z.literal('available'),
    referrals: z.literal('not_recorded'),
    selfRequests: z.literal('not_recorded'),
  }),
});
export type AttendanceFollowUpsResponse = z.infer<typeof attendanceFollowUpsResponseSchema>;
