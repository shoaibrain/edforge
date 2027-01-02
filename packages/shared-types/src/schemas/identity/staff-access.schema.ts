/**
 * Staff logins and the directory summary (Platform Core S7, CORE-7.B00;
 * LC-07, LC-08, UX-01, UX-02, UX-05, UX-10).
 */

import { z } from 'zod';
import { employmentStatusSchema, employmentTypeSchema, staffAccessStatusSchema, staffRoleSchema } from './staff.schema';
import { schoolRoleSchema } from './user.schema';
import { samePersonAnswerSchema } from './same-person.schema';

const count = z.number().int().min(0);
const countsBy = <T extends [string, ...string[]]>(values: z.ZodEnum<T>) =>
  z.object(Object.fromEntries(values.options.map((v) => [v, count])) as { [K in T[number]]: typeof count });
const onStaffSplit = z.object({ active: count, inactive: count });

/** `GET /staff/summary?schoolId=` (CORE-7.B05). */
export const staffSummaryQuerySchema = z.object({
  schoolId: z.string().uuid(),
});
export type StaffSummaryQueryDto = z.infer<typeof staffSummaryQuerySchema>;

/**
 * Counts over every staff member with an active assignment at the school,
 * each key present (zero when none), so the directory KPIs need no list
 * page. `total` counts each staff member once.
 *
 * `byAccessStatus` counts only people on staff: anyone whose employment has
 * ended (terminated, resigned, retired) is left out of it, as
 * `byAccessStatusScope: 'on_staff'` says. A response without the scope
 * comes from an older backend that counted everyone.
 *
 * `byRole` and `byDepartment` use the staff member's role and department at
 * this school (their assignment there, else their own), split into
 * `active` (on staff) and `inactive` (employment ended). `byDepartment` has a
 * `departmentId: null` bucket for people without a department and is sorted
 * by department name, that bucket last.
 */
export const staffSummarySchema = z.object({
  schoolId: z.string().uuid(),
  total: count,
  byEmploymentStatus: countsBy(employmentStatusSchema),
  byEmploymentType: countsBy(employmentTypeSchema),
  byAccessStatus: countsBy(staffAccessStatusSchema),
  byAccessStatusScope: z.literal('on_staff').optional(),
  /** Today's staff attendance, in the school's time zone. Left out when staff attendance is off or today is not marked. */
  awayToday: count.optional(),
  notSignedInToday: count.optional(),
  /** Staff leave pending from today to 90 days on. Only for those who decide leave; left out when it cannot be read. */
  leaveWaiting: count.optional(),
  byRole: z.object(
    Object.fromEntries(staffRoleSchema.options.map((r) => [r, onStaffSplit])) as { [K in z.infer<typeof staffRoleSchema>]: typeof onStaffSplit },
  ).optional(),
  byDepartment: z.array(onStaffSplit.extend({
    departmentId: z.string().nullable(),
    departmentName: z.string().nullable(),
  })).optional(),
});
export type StaffSummaryDto = z.infer<typeof staffSummarySchema>;

/**
 * `POST /staff/:staffId/account` (CORE-7.B02): give an existing staff member
 * a login. A same-tenant user with the staff member's email is linked;
 * otherwise a TenantUser is created and invited.
 */
export const createStaffAccountSchema = z.object({
  temporaryPassword: z.string().min(8).max(256).optional(),
  /** A staff role for the new login, on top of the one the job gives. Behind `acadLoginRole`. */
  role: schoolRoleSchema.exclude(['Parent', 'Student']).optional(),
  /** The school `role` applies at; needed only when the person works at more than one. */
  schoolId: z.string().min(1).optional(),
  samePerson: samePersonAnswerSchema.extend({
    /** The existing login that is this staff member's, to link instead of making one. */
    sameAs: z.string().uuid().optional(),
  }).optional(),
}).strict();
export type CreateStaffAccountDto = z.infer<typeof createStaffAccountSchema>;

export const staffAccountResultSchema = z.object({
  staffId: z.string().uuid(),
  userId: z.string().uuid(),
  outcome: z.enum(['created', 'linked']),
  accessStatus: staffAccessStatusSchema,
  /** Present when a role was asked for; false means the login exists but the role must be added from the person's roles. */
  roleGiven: z.boolean().optional(),
});
export type StaffAccountResultDto = z.infer<typeof staffAccountResultSchema>;
