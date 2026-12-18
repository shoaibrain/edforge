/**
 * Relationship lifecycle — Platform Core S11 (CORE-11.B00).
 *
 * The guardian directory (11.B05), the historical view of a student at a
 * school they left (11.B03), and the explicit student login (11.B06).
 */

import { z } from 'zod';
import { dateSchema, emailSchema } from '../common';
import { guardianLinkStatusSchema, guardianRelationshipSchema, studentStatusSchema } from './student.schema';

// ============================================
// Guardian directory — GET /academics/schools/:schoolId/guardians
// ============================================

export const guardianDirectoryQuerySchema = z.object({
  /** Matches a guardian's name, email or phone, and the linked students' names. */
  search: z.string().trim().max(100).optional(),
  linkStatus: guardianLinkStatusSchema.optional(),
  /** #1948 — guardians of students holding any of these tags today (comma list). */
  tagId: z.string().trim().max(400).optional(),
  /** #1948 — guardians of the students in this saved group today. */
  groupId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});
export type GuardianDirectoryQueryDto = z.infer<typeof guardianDirectoryQuerySchema>;

export const guardianDirectoryStudentSchema = z.object({
  studentId: z.string().uuid(),
  guardianId: z.string().optional(),
  firstName: z.string(),
  lastName: z.string(),
  currentGradeLevel: z.string(),
  relationship: guardianRelationshipSchema,
  linkStatus: guardianLinkStatusSchema,
});
export type GuardianDirectoryStudentDto = z.infer<typeof guardianDirectoryStudentSchema>;

/**
 * One guardian, gathered across the school's students by normalised email,
 * else normalised phone. `email` and `phone` are absent, or masked, for a
 * reader whose role may not see guardian contact details (`contactMasked`).
 */
export const guardianDirectoryItemSchema = z.object({
  /** Stable for the same guardian across requests; not an account id. */
  key: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string().optional(),
  phone: z.string().optional(),
  contactMasked: z.boolean(),
  contactRestricted: z.boolean().optional(),
  /** The best link status across the guardian's students: linked, invited, failed, then missing. */
  linkStatus: guardianLinkStatusSchema,
  students: z.array(guardianDirectoryStudentSchema).min(1),
});
export type GuardianDirectoryItemDto = z.infer<typeof guardianDirectoryItemSchema>;

export const guardianDirectoryPageSchema = z.object({
  items: z.array(guardianDirectoryItemSchema),
  lastEvaluatedKey: z.string().optional(),
  hasMore: z.boolean(),
  /** Guardians matching the query across every page. */
  total: z.number().int().min(0),
});
export type GuardianDirectoryPageDto = z.infer<typeof guardianDirectoryPageSchema>;

// ============================================
// Historical student — GET /academics/students/:id at a school the student left
// ============================================

export const historicalEnrollmentSchema = z.object({
  academicYearId: z.string(),
  gradeLevel: z.string(),
  status: z.string(),
  entryDate: dateSchema.optional(),
  exitWithdrawDate: dateSchema.optional(),
});
export type HistoricalEnrollmentDto = z.infer<typeof historicalEnrollmentSchema>;

/**
 * CORE-11.B03 (XM-04, POL-05) — what a school the student transferred away
 * from may still read: who they were and their enrollments there. Enough for
 * that school's invoices, statements and receipts; no guardian, contact,
 * health or notes fields.
 */
export const historicalStudentSchema = z.object({
  historical: z.literal(true),
  studentId: z.string().uuid(),
  /** The school the student belongs to now. */
  schoolId: z.string().uuid(),
  /** The school asked about, which the student has left. */
  historicalSchoolId: z.string().uuid(),
  firstName: z.string(),
  lastName: z.string(),
  fullName: z.string(),
  studentNumber: z.string().optional(),
  emisStudentId: z.string().optional(),
  currentGradeLevel: z.string(),
  status: studentStatusSchema,
  enrollmentDate: dateSchema.optional(),
  enrollmentsAtSchool: z.array(historicalEnrollmentSchema),
});
export type HistoricalStudentDto = z.infer<typeof historicalStudentSchema>;

// ============================================
// Student login — POST /academics/students/:id/account
// ============================================

/** CORE-11.B06 (GP-10, POL-06) — create the student's portal login. Without `email`, the student's contact email is used. */
export const createStudentLoginSchema = z.object({ email: emailSchema.optional() }).strict();
export type CreateStudentLoginDto = z.infer<typeof createStudentLoginSchema>;

export const studentLoginResultSchema = z.object({
  studentId: z.string().uuid(),
  /** `invited`: a new account was created and its invitation sent; `linked`: an existing account of this student was linked. */
  loginStatus: z.enum(['invited', 'linked']),
});
export type StudentLoginResultDto = z.infer<typeof studentLoginResultSchema>;
