/**
 * edforge-saas-frontend#1050, #1735, #1736 — the school's setup problems an
 * admin or principal has to decide, each naming the classrooms it touches:
 * `GET /academics/sections?schoolId=&view=attention[&academicYearId=][&date=]`.
 *
 * Only what the server could read is reported: a check whose read failed is
 * named in `unchecked` instead of being reported as clear.
 */
import { z } from 'zod';
import { dateSchema } from '../common';

export const sectionAttentionQuerySchema = z.object({
  schoolId: z.string().uuid(),
  view: z.literal('attention'),
  /** Default: the school's current year. */
  academicYearId: z.string().uuid().optional(),
  /** The first day the bell checks look at (default today); they look at the next school day of each weekday from it. */
  date: dateSchema.optional(),
});
export type SectionAttentionQueryDto = z.infer<typeof sectionAttentionQuerySchema>;

export const attentionSectionSchema = z.object({
  sectionId: z.string(),
  name: z.string(),
  gradeLevels: z.array(z.string()),
  /** Students on the roster (small_roster only). */
  enrolled: z.number().int().optional(),
});
export type AttentionSectionDto = z.infer<typeof attentionSectionSchema>;

export const ATTENTION_KINDS = [
  'inactive_teacher',
  'no_teacher',
  'no_meetings',
  'untimed_period',
  'teacher_clash',
  'no_days_off',
  'small_roster',
  'tax_ids',
  'grading_unconfirmed',
  'exam_not_ready',
] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

const base = {
  /** `blocker`: classes cannot run as planned; `check`: may be intended, the admin confirms. */
  severity: z.enum(['blocker', 'check']),
  sections: z.array(attentionSectionSchema),
};

export const attentionItemSchema = z.discriminatedUnion('kind', [
  /** The classrooms' teacher of record or another member of their staff is not active. */
  z.object({
    kind: z.literal('inactive_teacher'),
    ...base,
    staffId: z.string(),
    staffName: z.string().nullable(),
    employmentStatus: z.string(),
  }),
  /** Open classrooms with no class teacher (teacher of record). */
  z.object({ kind: z.literal('no_teacher'), ...base }),
  /** Open classrooms with no weekly periods. */
  z.object({ kind: z.literal('no_meetings'), ...base }),
  /** Classrooms meet in a class period that the bell for their grade does not time, so those meetings do not take place. */
  z.object({
    kind: z.literal('untimed_period'),
    ...base,
    classPeriodId: z.string(),
    periodName: z.string().nullable(),
    bellScheduleId: z.string().nullable(),
    bellName: z.string().nullable(),
    /** Weekdays (0 = Sunday) on which it happens. */
    weekdays: z.array(z.number().int().min(0).max(6)),
  }),
  /** One person on the staff of two classrooms that meet at the same time. */
  z.object({
    kind: z.literal('teacher_clash'),
    ...base,
    staffId: z.string(),
    staffName: z.string().nullable(),
    periodName: z.string().nullable(),
    weekdays: z.array(z.number().int().min(0).max(6)),
  }),
  /** The year has no closed day other than the weekly days off. */
  z.object({ kind: z.literal('no_days_off'), ...base, academicYearId: z.string() }),
  /** Classrooms of the same class group with fewer students than the group's largest classroom. */
  z.object({ kind: z.literal('small_roster'), ...base, sectionNumber: z.string(), groupSize: z.number().int() }),
  /** The PAN or VAT number printed on receipts is missing (PAN) or a placeholder such as all zeros. */
  z.object({
    kind: z.literal('tax_ids'),
    ...base,
    pan: z.enum(['missing', 'placeholder', 'ok']),
    vat: z.enum(['missing', 'placeholder', 'ok']),
  }),
  /** The grading scale and pass mark in use are the app's defaults, never saved by the school. */
  z.object({
    kind: z.literal('grading_unconfirmed'),
    ...base,
    policyId: z.string().nullable(),
    policyName: z.string().nullable(),
    passMark: z.number().nullable(),
  }),
  /** An exam starting within three weeks that has no papers, or is still a draft. */
  z.object({
    kind: z.literal('exam_not_ready'),
    ...base,
    examId: z.string(),
    examName: z.string(),
    startDate: dateSchema,
    papers: z.number().int(),
    status: z.string(),
  }),
]);
export type AttentionItemDto = z.infer<typeof attentionItemSchema>;

/** At most this many teachers are named; `count` is always the full number. */
export const READINESS_NAMED_LIMIT = 50;

export const attentionReadinessSchema = z.object({
  /** Active students at the school (test records left out) with no guardian on their record. */
  studentsWithoutGuardian: z.number().int().nonnegative().nullable(),
  /** Active staff with the Teacher role at the school who are on no open classroom of the year. */
  teachersWithoutClasses: z.object({
    count: z.number().int().nonnegative(),
    staff: z.array(z.object({ staffId: z.string(), name: z.string().nullable() })),
  }).nullable(),
});
export type AttentionReadinessDto = z.infer<typeof attentionReadinessSchema>;

export const sectionAttentionResponseSchema = z.object({
  schoolId: z.string(),
  academicYearId: z.string().nullable(),
  /** The school days the bell and clash checks looked at. */
  checkedDates: z.array(dateSchema),
  items: z.array(attentionItemSchema),
  /** Checks that could not run because a read failed. */
  unchecked: z.array(z.enum(ATTENTION_KINDS)),
  /**
   * #1892 — school readiness counts for the admin Today. A count is null when
   * its read failed. Staff sign-in states come from `GET /staff/summary`
   * (`byAccessStatus`); timetable blockers are the `items` above.
   */
  readiness: attentionReadinessSchema.optional(),
});
export type SectionAttentionResponseDto = z.infer<typeof sectionAttentionResponseSchema>;
