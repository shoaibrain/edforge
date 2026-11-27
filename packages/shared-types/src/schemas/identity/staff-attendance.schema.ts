/**
 * Staff attendance (hajiri) — Identity Service.
 *
 * One record per school per day: who was present, late, away for half the
 * day or absent, and who marked it. A school turns it on with
 * `features.staffAttendance` on its configuration; it is off by default.
 * Leave stays the source of "on leave": a staff member on approved leave is
 * recorded as `on_leave`, never as absent.
 */

import { z } from 'zod';

export const staffAttendanceStatusSchema = z.enum(['present', 'late', 'half_day', 'absent', 'on_leave']);
export type StaffAttendanceStatus = z.infer<typeof staffAttendanceStatusSchema>;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');

export const staffAttendanceEntrySchema = z.object({
  staffId: z.string().uuid(),
  status: staffAttendanceStatusSchema,
  /** Arrival time for `present` / `late`, in the school's time zone. */
  checkIn: clock.optional(),
  note: z.string().max(200).optional(),
});
export type StaffAttendanceEntryDto = z.infer<typeof staffAttendanceEntrySchema>;

/** PUT /schools/:schoolId/staff-attendance/:date — replaces the day's entries. */
export const markStaffAttendanceSchema = z.object({
  entries: z.array(staffAttendanceEntrySchema).min(1).max(500),
  /** The `version` the client last read; a newer row on the server is a 409. */
  expectedVersion: z.number().int().optional(),
});
export type MarkStaffAttendanceDto = z.infer<typeof markStaffAttendanceSchema>;

export const staffAttendanceQuerySchema = z.object({ from: isoDay, to: isoDay });
export type StaffAttendanceQueryDto = z.infer<typeof staffAttendanceQuerySchema>;

export const staffAttendanceDaySchema = z.object({
  schoolId: z.string(),
  date: isoDay,
  entries: z.array(staffAttendanceEntrySchema),
  markedBy: z.string(),
  markedByName: z.string().optional(),
  markedAt: z.string(),
  version: z.number().int(),
});
export type StaffAttendanceDayDto = z.infer<typeof staffAttendanceDaySchema>;

/** GET /schools/:schoolId/staff-attendance — `enabled` mirrors the school's feature switch. */
export const staffAttendanceRangeResponseSchema = z.object({
  enabled: z.boolean(),
  days: z.array(staffAttendanceDaySchema),
});
export type StaffAttendanceRangeResponseDto = z.infer<typeof staffAttendanceRangeResponseSchema>;
