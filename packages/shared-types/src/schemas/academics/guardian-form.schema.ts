/**
 * #1778 — guardian forms: the school asks families a few questions (a trip
 * permission slip, a survey), optionally with a typed-name signature, by a
 * due date; each guardian answers once per child and may change the answer
 * until the due date.
 */
import { z } from 'zod';
import { dateSchema } from '../common';

export const GUARDIAN_FORM_STATUSES = ['draft', 'published', 'closed'] as const;
export const guardianFormStatusSchema = z.enum(GUARDIAN_FORM_STATUSES);
export type GuardianFormStatus = z.infer<typeof guardianFormStatusSchema>;

export const GUARDIAN_FORM_QUESTION_TYPES = ['yes_no', 'choice', 'text'] as const;
export const guardianFormQuestionTypeSchema = z.enum(GUARDIAN_FORM_QUESTION_TYPES);
export type GuardianFormQuestionType = z.infer<typeof guardianFormQuestionTypeSchema>;

export const GUARDIAN_FORM_MAX_QUESTIONS = 20;
export const GUARDIAN_FORM_TEXT_MAX = 2000;

const gradeLevelsSchema = z.array(z.string().trim().min(1).max(20)).min(1).max(30);
const sectionIdsSchema = z.array(z.string().uuid()).min(1).max(50);

export const guardianFormQuestionSchema = z
  .object({
    /** Stable id the answers are keyed by. */
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/, 'A letter or digit, then letters, digits, _ or -; at most 40'),
    type: guardianFormQuestionTypeSchema,
    label: z.string().trim().min(1).max(300),
    /** The choices of a `choice` question; none for other types. */
    options: z.array(z.string().trim().min(1).max(100)).min(2).max(20).optional(),
    required: z.boolean().default(false),
  })
  .superRefine((q, ctx) => {
    if (q.type === 'choice') {
      if (!q.options) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'A choice question needs at least two options' });
      else if (new Set(q.options).size !== q.options.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'Options must differ' });
    } else if (q.options) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'Only a choice question has options' });
    }
  });
export type GuardianFormQuestion = z.infer<typeof guardianFormQuestionSchema>;

const questionsSchema = z
  .array(guardianFormQuestionSchema)
  .max(GUARDIAN_FORM_MAX_QUESTIONS)
  .refine((qs) => new Set(qs.map((q) => q.id)).size === qs.length, 'Question ids must differ');

export const guardianFormSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type GuardianFormSchoolQueryDto = z.infer<typeof guardianFormSchoolQuerySchema>;

export const guardianFormListQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Forms due on or after this day; 90 days back by default. */
  from: dateSchema.optional(),
});
export type GuardianFormListQueryDto = z.infer<typeof guardianFormListQuerySchema>;

const formBody = {
  title: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(5000),
  /** The last day (school time zone) a guardian can answer. */
  dueDate: dateSchema,
  questions: questionsSchema,
  /** The guardian types their full name to sign. */
  requiresSignature: z.boolean(),
  /** Families only of students in these grades; staff always see the form. */
  gradeLevels: gradeLevelsSchema,
  /** Families only of students in these classrooms. */
  sectionIds: sectionIdsSchema,
};

export const createGuardianFormSchema = z
  .object({
    title: formBody.title,
    body: formBody.body.optional(),
    dueDate: formBody.dueDate,
    questions: formBody.questions.default([]),
    requiresSignature: formBody.requiresSignature.default(false),
    gradeLevels: formBody.gradeLevels.optional(),
    sectionIds: formBody.sectionIds.optional(),
    /** False keeps it a draft that families do not see. */
    publish: z.boolean().default(false),
  })
  .refine((f) => f.questions.length > 0 || f.requiresSignature, { message: 'A form needs a question or a signature', path: ['questions'] });
export type CreateGuardianFormDto = z.infer<typeof createGuardianFormSchema>;

export const updateGuardianFormSchema = z.object({
  title: formBody.title.optional(),
  body: formBody.body.nullable().optional(),
  dueDate: formBody.dueDate.optional(),
  /** Only while a draft: answers are kept against these questions. */
  questions: formBody.questions.optional(),
  requiresSignature: formBody.requiresSignature.optional(),
  gradeLevels: formBody.gradeLevels.nullable().optional(),
  sectionIds: formBody.sectionIds.nullable().optional(),
  /** publish: families can see and answer; close: no more answers. */
  action: z.enum(['publish', 'close']).optional(),
  version: z.number().int().positive(),
});
export type UpdateGuardianFormDto = z.infer<typeof updateGuardianFormSchema>;

export const guardianFormChildSchema = z.object({
  studentId: z.string().uuid(),
  submittedAt: z.string().optional(),
});

export const guardianFormResponseSchema = z.object({
  formId: z.string().uuid(),
  schoolId: z.string().uuid(),
  title: z.string(),
  body: z.string().optional(),
  dueDate: z.string(),
  questions: z.array(guardianFormQuestionSchema),
  requiresSignature: z.boolean(),
  gradeLevels: z.array(z.string()).optional(),
  sectionIds: z.array(z.string()).optional(),
  status: guardianFormStatusSchema,
  /** Families: each linked child the form is for, and when it was answered. */
  children: z.array(guardianFormChildSchema).optional(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number().int(),
});
export type GuardianFormResponseDto = z.infer<typeof guardianFormResponseSchema>;

export const guardianFormListSchema = z.object({
  items: z.array(guardianFormResponseSchema),
  /** The read stopped early; narrow with `from`. */
  partial: z.boolean().optional(),
});
export type GuardianFormListDto = z.infer<typeof guardianFormListSchema>;

export const guardianFormAnswerSchema = z.union([z.boolean(), z.string().trim().min(1).max(GUARDIAN_FORM_TEXT_MAX)]);

export const submitGuardianFormResponseSchema = z.object({
  /** Question id → answer: true/false for yes_no, one option for choice, text for text. */
  answers: z
    .record(z.string(), guardianFormAnswerSchema)
    .refine((a) => Object.keys(a).length <= GUARDIAN_FORM_MAX_QUESTIONS, `At most ${GUARDIAN_FORM_MAX_QUESTIONS} answers`),
  /** The guardian's typed full name, when the form asks for a signature. */
  signatureName: z.string().trim().min(2).max(150).optional(),
  /** The response's version when changing an earlier answer; leave out the first time. */
  version: z.number().int().positive().optional(),
});
export type SubmitGuardianFormResponseDto = z.infer<typeof submitGuardianFormResponseSchema>;

export const guardianFormSignatureSchema = z.object({
  name: z.string(),
  signedAt: z.string(),
  signedBy: z.string(),
});

export const guardianFormStudentResponseSchema = z.object({
  formId: z.string().uuid(),
  studentId: z.string().uuid(),
  answers: z.record(z.string(), z.union([z.boolean(), z.string()])),
  signature: guardianFormSignatureSchema.optional(),
  submittedBy: z.string(),
  submittedAt: z.string(),
  version: z.number().int(),
});
export type GuardianFormStudentResponseDto = z.infer<typeof guardianFormStudentResponseSchema>;

export const GUARDIAN_FORM_RESPONSE_STATES = ['answered', 'missing'] as const;

export const guardianFormResponsesQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** answered: the responses in; missing: the students the form is for with none yet. */
  state: z.enum(GUARDIAN_FORM_RESPONSE_STATES).default('answered'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
export type GuardianFormResponsesQueryDto = z.infer<typeof guardianFormResponsesQuerySchema>;

export const guardianFormResponsesListSchema = z.object({
  state: z.enum(GUARDIAN_FORM_RESPONSE_STATES),
  /** answered: one per student who has a response. */
  items: z.array(guardianFormStudentResponseSchema).optional(),
  /** missing: the student ids with no response, in id order. */
  missingStudentIds: z.array(z.string()).optional(),
  /** missing: how many students in all have no response. */
  missingTotal: z.number().int().optional(),
  nextCursor: z.string().optional(),
});
export type GuardianFormResponsesListDto = z.infer<typeof guardianFormResponsesListSchema>;

/** #2421 — POST /academics/forms/:formId/remind: the guardians of students with no answer, at most once a school day each. */
export const GUARDIAN_FORM_REMIND_STATUSES = ['sent', 'already_sent', 'nobody', 'disabled'] as const;
export const guardianFormRemindResultSchema = z.object({
  status: z.enum(GUARDIAN_FORM_REMIND_STATUSES),
  /** The school day the reminder belongs to (school time zone). */
  date: z.string(),
  /** Students the form is for with no answer yet. */
  missingTotal: z.number().int().min(0),
  /** Guardians reminded by this call. */
  sent: z.number().int().min(0),
  /** Guardians already reminded today, so not sent again. */
  skipped: z.number().int().min(0),
  /** Students with no answer and no guardian who signs in, so no reminder can reach them in the app. */
  unreachable: z.number().int().min(0),
});
export type GuardianFormRemindResultDto = z.infer<typeof guardianFormRemindResultSchema>;
