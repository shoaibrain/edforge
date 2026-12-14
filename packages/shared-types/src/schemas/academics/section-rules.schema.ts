/**
 * Classroom (Ed-Fi Section) integrity rules — the shared contract for
 * create, edit and the `/sections/check` dry run (ACAD-3.B09, #1264), so
 * the classroom form's checks and the save agree. Same envelope as the
 * course rules: blocking codes leave the API as `{ code, message, meta }`.
 */

import { z } from 'zod';
import { dateSchema } from '../common';
import {
  createSectionSchema,
  sectionMeetingSchema,
  updateSectionSchema,
} from './course-section.schema';

/** Periods a week a teacher can carry before the check warns. */
export const SECTION_TEACHER_LOAD_LIMIT = 30;

export const sectionRuleFieldSchema = z.enum([
  'academicYearId',
  'courseId',
  'sectionNumber',
  'primaryTeacherId',
  'staff',
  'locationId',
  'meetings',
  'maxEnrollment',
  'effectiveDate',
]);
export type SectionRuleField = z.infer<typeof sectionRuleFieldSchema>;

const issueBase = { field: sectionRuleFieldSchema.optional(), message: z.string() };
const errorIssue = { ...issueBase, severity: z.literal('error') };
const warningIssue = { ...issueBase, severity: z.literal('warning') };
const meetingMeta = { dayOfWeek: z.number().int().min(0).max(6), classPeriodId: z.string() };
/** #1763: the names the message already carries, for a form that wants to show them apart. */
const clashNames = { dayName: z.string().optional(), periodName: z.string().optional() };

export const sectionRuleIssueSchema = z.discriminatedUnion('code', [
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_YEAR_CLOSED'),
    /** `status` is the year's status, or `not_found`. */
    meta: z.object({ academicYearId: z.string(), status: z.string() }),
  }),
  z.object({ ...errorIssue, code: z.literal('SECTION_COURSE_INACTIVE'), meta: z.object({ courseId: z.string() }) }),
  z.object({ ...errorIssue, code: z.literal('COURSE_ARCHIVED'), meta: z.object({ courseId: z.string() }) }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_IDENTIFIER_TAKEN'),
    meta: z.object({ existingSectionId: z.string(), suggestion: z.string() }),
  }),
  z.object({ ...errorIssue, code: z.literal('SECTION_STAFF_DUPLICATE'), meta: z.object({ staffIds: z.array(z.string()).min(1) }) }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_TEACHER_OF_RECORD_REQUIRED'),
    /** How many TeacherOfRecord entries the staff list holds (must be exactly one). */
    meta: z.object({ count: z.number().int().min(0) }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_STAFF_CONFLICT'),
    /** primaryTeacherId / coTeacherIds sent beside staff[] that name different people. */
    meta: z.object({ fields: z.array(z.enum(['primaryTeacherId', 'coTeacherIds'])).min(1) }),
  }),
  z.object({ ...errorIssue, code: z.literal('SECTION_MEETING_DUPLICATE'), meta: z.object(meetingMeta) }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_MEETING_NOT_SCHOOL_DAY'),
    meta: z.object({ ...meetingMeta, schoolDays: z.array(z.number().int()) }),
  }),
  z.object({
    ...issueBase,
    /** `warning` when the person is a co-teacher or support teacher in either classroom (FE#1050): the school's own arrangement. */
    severity: z.enum(['error', 'warning']),
    code: z.literal('SECTION_TEACHER_CLASH'),
    /** `otherClassPeriodId`: the other classroom's period, when a different period overlaps in time (R4B-11). */
    meta: z.object({ ...meetingMeta, ...clashNames, staffId: z.string(), staffName: z.string().optional(), sectionId: z.string(), otherClassPeriodId: z.string().optional() }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_ROOM_CLASH'),
    meta: z.object({ ...meetingMeta, ...clashNames, locationId: z.string(), sectionId: z.string(), otherClassPeriodId: z.string().optional() }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_CAPACITY_BELOW_ENROLLMENT'),
    meta: z.object({ maxEnrollment: z.number().int(), enrolled: z.number().int() }),
  }),
  z.object({
    ...errorIssue,
    code: z.literal('SECTION_EFFECTIVE_DATE_IN_FUTURE'),
    meta: z.object({ effectiveDate: z.string() }),
  }),
  z.object({
    ...warningIssue,
    code: z.literal('SECTION_MEETINGS_DIFFER_FROM_COURSE'),
    meta: z.object({ placed: z.number().int(), periodsPerWeek: z.number().int() }),
  }),
  z.object({
    ...warningIssue,
    code: z.literal('SECTION_TEACHER_OVERLOADED'),
    meta: z.object({ staffId: z.string(), periods: z.number().int(), limit: z.number().int() }),
  }),
]);
export type SectionRuleIssue = z.infer<typeof sectionRuleIssueSchema>;
export type SectionRuleCode = SectionRuleIssue['code'];

/**
 * ACAD-3.B01 (#1246.1): roster refusals on `POST /academics/sections/{id}/students`,
 * beside 2.B02's `SECTION_STUDENT_GRADE_NOT_IN_COURSE`. `meta.sectionId` is the
 * student's other classroom. Both leave the API as 409.
 */
export const sectionEnrollIssueSchema = z.discriminatedUnion('code', [
  z.object({ code: z.literal('SECTION_COURSE_ALREADY_TAKEN'), message: z.string(), meta: z.object({ sectionId: z.string() }) }),
  z.object({
    code: z.literal('SECTION_STUDENT_CLASH'),
    message: z.string(),
    meta: z.object({ sectionId: z.string(), dayOfWeek: z.number().int().min(0).max(6), classPeriodId: z.string() }),
  }),
]);
export type SectionEnrollIssue = z.infer<typeof sectionEnrollIssueSchema>;

/**
 * ACAD-3.B10 (#1265.1, ADR-06): a closed classroom refuses enroll, attendance,
 * grade, classwork and classroom edits with 409 SECTION_CLOSED. Part 2
 * (ACAD-4.B07) adds TERM_FINALIZED and COURSE_ARCHIVED to the same rule.
 */
export const sectionLockIssueSchema = z.object({
  code: z.literal('SECTION_CLOSED'),
  message: z.string(),
  meta: z.object({ sectionId: z.string(), endDate: z.string().optional() }),
});
export type SectionLockIssue = z.infer<typeof sectionLockIssueSchema>;

/** ACAD-4.B07 (#1265.2): a classroom term with finalized grades refuses grade and classwork writes for that term. */
export const termLockIssueSchema = z.object({
  code: z.literal('TERM_FINALIZED'),
  message: z.string(),
  meta: z.object({ sectionId: z.string(), courseId: z.string(), termId: z.string() }),
});
export type TermLockIssue = z.infer<typeof termLockIssueSchema>;

/** ACAD-4.B07 (#1265.3): an archived course takes no new classrooms or offerings. */
export const courseLockIssueSchema = z.object({
  code: z.literal('COURSE_ARCHIVED'),
  message: z.string(),
  meta: z.object({ courseId: z.string() }),
});
export type CourseLockIssue = z.infer<typeof courseLockIssueSchema>;

/** Every academic write-lock refusal (ADR-06); when several apply, SECTION_CLOSED wins, then TERM_FINALIZED, then COURSE_ARCHIVED. */
export const academicLockIssueSchema = z.discriminatedUnion('code', [sectionLockIssueSchema, termLockIssueSchema, courseLockIssueSchema]);
export type AcademicLockIssue = z.infer<typeof academicLockIssueSchema>;

/** ACAD-3.B07 (#1246.8): who can join a classroom, and why not. */
export const sectionEligibleStudentsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Name or student number; two characters or more. */
  search: z.string().max(100).optional(),
});
export type SectionEligibleStudentsQueryDto = z.infer<typeof sectionEligibleStudentsQuerySchema>;

export const sectionEligibleStudentSchema = z.object({
  studentId: z.string(),
  studentName: z.string().optional(),
  studentNumber: z.string().optional(),
  currentGradeLevel: z.string().optional(),
  /** The student's enrollment status for the classroom's year. */
  enrollmentStatus: z.string(),
  eligible: z.boolean(),
  /** Why not, as the enroll would refuse: the same codes. */
  reason: z.enum(['STUDENT_NOT_ACTIVE', 'STUDENT_NOT_ENROLLED_FOR_YEAR', 'SECTION_COURSE_ALREADY_TAKEN', 'SECTION_STUDENT_CLASH']).optional(),
  /** The other classroom, with the shared day and period for a clash. */
  meta: z.object({
    sectionId: z.string(),
    dayOfWeek: z.number().int().optional(),
    classPeriodId: z.string().optional(),
  }).optional(),
});
export type SectionEligibleStudentDto = z.infer<typeof sectionEligibleStudentSchema>;

export const sectionEligibleStudentsResponseSchema = z.object({
  sectionId: z.string(),
  /** The course's grades; empty means every grade is listed. */
  courseGrades: z.array(z.string()),
  items: z.array(sectionEligibleStudentSchema),
  total: z.number().int().min(0),
});
export type SectionEligibleStudentsResponseDto = z.infer<typeof sectionEligibleStudentsResponseSchema>;

/** ACAD-3.B05 (#1246.5): the class list PDF on the school letterhead. */
export const sectionRosterPdfQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Comma-separated optional columns: studentId, grade. */
  include: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.enum(['studentId', 'grade'])))
    .optional(),
  order: z.enum(['name', 'studentId', 'grade']).default('name'),
  /** Comma-separated student ids: print only these. */
  students: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(500))
    .optional(),
  /** The school day printed on the list (default: today, UTC). */
  printedOn: dateSchema.optional(),
});
export type SectionRosterPdfQueryDto = z.infer<typeof sectionRosterPdfQuerySchema>;

/**
 * ACAD-3.B08 (#1246.9): students in classrooms whose course does not include
 * their grade, so schools can fix rows written before the 2.B02 check.
 * Read-only; feeds the S10 reconciliation.
 */
export const sectionGradeMismatchQuerySchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid().optional(),
});
export type SectionGradeMismatchQueryDto = z.infer<typeof sectionGradeMismatchQuerySchema>;

export const sectionGradeMismatchReportSchema = z.object({
  schoolId: z.string(),
  academicYearId: z.string().optional(),
  sectionsChecked: z.number().int().min(0),
  studentsChecked: z.number().int().min(0),
  mismatchCount: z.number().int().min(0),
  sections: z.array(z.object({
    sectionId: z.string(),
    sectionName: z.string(),
    courseId: z.string(),
    courseName: z.string().optional(),
    academicYearId: z.string(),
    courseGrades: z.array(z.string()),
    students: z.array(z.object({
      studentId: z.string(),
      studentName: z.string().optional(),
      studentNumber: z.string().optional(),
      /** The student's current grade, or the one stored when they joined if the record has none. */
      gradeLevel: z.string().optional(),
    })),
  })),
});
export type SectionGradeMismatchReportDto = z.infer<typeof sectionGradeMismatchReportSchema>;

/** HTTP status for each blocking code a save can raise; everything not listed is 400. */
export const SECTION_ERROR_HTTP_STATUS: Partial<Record<SectionRuleCode, 400 | 409>> = {
  SECTION_IDENTIFIER_TAKEN: 409,
};

/**
 * A dry run of create or update. The create draft is partial because the
 * form checks while it is being filled; each rule runs only on the fields
 * present.
 */
export const checkSectionRequestSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('create'),
    section: createSectionSchema.partial().extend({ schoolId: z.string().uuid() }),
  }),
  z.object({
    mode: z.literal('update'),
    schoolId: z.string().uuid(),
    sectionId: z.string().uuid(),
    section: updateSectionSchema,
  }),
]);
export type CheckSectionRequestDto = z.infer<typeof checkSectionRequestSchema>;

export const checkSectionResponseSchema = z.object({
  errors: z.array(sectionRuleIssueSchema),
  warnings: z.array(sectionRuleIssueSchema),
});
export type CheckSectionResponseDto = z.infer<typeof checkSectionResponseSchema>;

/** The academic year is the Ed-Fi Session here; a section is unique per course and year. */
export const sectionIdentifierAvailabilityQuerySchema = z.object({
  schoolId: z.string().uuid(),
  courseId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  identifier: createSectionSchema.shape.sectionNumber.optional(),
  /** On edit: the classroom itself, which never takes its own identifier. */
  excludeSectionId: z.string().uuid().optional(),
});
export type SectionIdentifierAvailabilityQueryDto = z.infer<typeof sectionIdentifierAvailabilityQuerySchema>;

export const sectionIdentifierAvailabilityResponseSchema = z.object({
  /** Absent when no identifier was asked about. */
  available: z.boolean().optional(),
  existingSectionId: z.string().uuid().optional(),
  /** The next free identifier for the course this year. */
  nextIdentifier: z.string(),
});
export type SectionIdentifierAvailabilityResponseDto = z.infer<typeof sectionIdentifierAvailabilityResponseSchema>;

const csvIds = z
  .string()
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.string().uuid()).max(10));

export const sectionAvailabilityQuerySchema = z.object({
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  termId: z.string().uuid().optional(),
  /** Comma-separated staff ids. */
  staffIds: csvIds.optional(),
  locationId: z.string().uuid().optional(),
  excludeSectionId: z.string().uuid().optional(),
});
export type SectionAvailabilityQueryDto = z.infer<typeof sectionAvailabilityQuerySchema>;

export const sectionBusyCellSchema = sectionMeetingSchema.extend({
  reason: z.enum(['teacher', 'room']),
  sectionId: z.string(),
  /** e.g. "7A Science". */
  label: z.string(),
  staffId: z.string().optional(),
});
export type SectionBusyCell = z.infer<typeof sectionBusyCellSchema>;

export const sectionAvailabilityResponseSchema = z.object({
  schoolDays: z.array(z.number().int().min(0).max(6)),
  classPeriods: z.array(z.object({ classPeriodId: z.string(), classPeriodName: z.string().optional() })),
  busy: z.array(sectionBusyCellSchema),
  /** Every school day and class period where none of the staff and not the room is busy. */
  free: z.array(sectionMeetingSchema),
});
export type SectionAvailabilityResponseDto = z.infer<typeof sectionAvailabilityResponseSchema>;

export const sectionImpactResponseSchema = z.object({
  sectionId: z.string().uuid(),
  enrolledStudents: z.number().int().min(0),
  /** Days the register was taken (bulk section attendance writes the day marker). */
  attendanceDays: z.number().int().min(0),
  gradeRecords: z.number().int().min(0),
  classworkItems: z.number().int().min(0),
  /** Once attendance or marks exist the identifier is the classroom's record name and stays as it is. */
  identifierLocked: z.boolean(),
  /** First recorded attendance or mark date, when any. */
  firstRecordDate: dateSchema.optional(),
});
export type SectionImpactResponseDto = z.infer<typeof sectionImpactResponseSchema>;

const LETTERS = (n: number): string => {
  let out = '';
  for (let i = n; i > 0; i = Math.floor((i - 1) / 26)) out = String.fromCharCode(65 + ((i - 1) % 26)) + out;
  return out;
};

/** Case and surrounding spaces don't make two identifiers different. */
export function sameSectionIdentifier(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

/**
 * The next free identifier after those a course already uses this year:
 * 6A, 6B → 6C; 1, 2 → 3; none → A. The prefix is the one most used. Same
 * rule as the classroom form (`nextIdentifier`, classroom-rules.ts).
 */
export function nextSectionIdentifier(used: readonly string[]): string {
  const taken = new Set(used.map((u) => u.trim().toUpperCase()));
  const parsed = used.map((u) => u.trim().match(/^(.*?)([A-Z]+|\d+)$/i)).filter((m): m is RegExpMatchArray => !!m);
  const counts = new Map<string, number>();
  for (const m of parsed) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  const base = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  const group = parsed.filter((m) => m[1] === base);
  const numeric = group.length > 0 && group.every((m) => /^\d+$/.test(m[2]));
  for (let n = 1; n < 10_000; n++) {
    const candidate = `${base}${numeric ? n : LETTERS(n)}`;
    if (!taken.has(candidate.toUpperCase())) return candidate;
  }
  return `${base}${used.length + 1}`;
}
