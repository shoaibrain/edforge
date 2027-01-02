/**
 * #1938 — admissions inquiries (the lead pipeline): the lead, its stage, the
 * next follow-up date, a dated activity log, and admission of the lead
 * through the one-call admission (#1259). Routes: `/academics/inquiries*`,
 * behind the `acadInquiries` flag.
 */
import { z } from 'zod';
import { admissionResponseSchema, admissionSchema } from '../enrollment/admission.schema';

export const INQUIRY_STAGES = ['inquiry', 'visit', 'test', 'offer', 'admitted', 'lost'] as const;
export type InquiryStage = (typeof INQUIRY_STAGES)[number];
export const INQUIRY_OPEN_STAGES: readonly InquiryStage[] = ['inquiry', 'visit', 'test', 'offer'];
/** `admitted` is reached only through the admit route, never set by hand. */
export const INQUIRY_MANUAL_STAGES = ['inquiry', 'visit', 'test', 'offer', 'lost'] as const;
export const INQUIRY_SOURCES = ['walk_in', 'phone', 'referral', 'social', 'website', 'event', 'other'] as const;
export type InquirySource = (typeof INQUIRY_SOURCES)[number];
/** Why a lead was lost. The free-text `lostReason` beside it is an optional note; a close with only the note is still taken, so the current desk keeps working. */
export const INQUIRY_LOST_REASON_CODES = ['chose_other_school', 'fees', 'distance', 'no_seat', 'no_response', 'moved_away', 'other'] as const;
export type InquiryLostReasonCode = (typeof INQUIRY_LOST_REASON_CODES)[number];
export const INQUIRY_ACTIVITY_KINDS = ['call', 'message', 'visit', 'test', 'meeting', 'note'] as const;
export type InquiryActivityKind = (typeof INQUIRY_ACTIVITY_KINDS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export const inquiryChildSchema = z.object({
  givenName: z.string().trim().min(1).max(80),
  familyName: z.string().trim().min(1).max(80),
  dateOfBirth: isoDate.optional(),
  gender: z.enum(['male', 'female', 'other']).optional(),
}).strict();

export const inquiryGuardianSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(6).max(24),
  email: z.string().email().max(200).optional(),
  relation: z.string().trim().min(1).max(40).optional(),
}).strict();

export const inquirySchoolQuerySchema = z.object({ schoolId: z.string().uuid() }).strict();

export const inquiryListQuerySchema = z.object({
  schoolId: z.string().uuid(),
  stage: z.enum(INQUIRY_STAGES).optional(),
  /** `due` lists open inquiries whose follow-up date is today or earlier on the school's calendar. */
  due: z.literal('true').optional(),
  assignedStaffId: z.string().uuid().optional(),
  source: z.enum(INQUIRY_SOURCES).optional(),
  /** Send `limit` or `cursor` for one page; neither returns every inquiry. */
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(400).optional(),
}).strict();

export const createInquirySchema = z.object({
  schoolId: z.string().uuid(),
  child: inquiryChildSchema,
  gradeSought: z.string().trim().min(1).max(20),
  academicYearId: z.string().uuid().optional(),
  guardian: inquiryGuardianSchema,
  source: z.enum(INQUIRY_SOURCES),
  note: z.string().trim().min(1).max(1000).optional(),
  nextFollowUpOn: isoDate.optional(),
  assignedStaffId: z.string().uuid().optional(),
  /** Record it although an open inquiry for the same child exists. */
  confirmNew: z.boolean().optional(),
}).strict();

export const updateInquirySchema = z.object({
  child: inquiryChildSchema.optional(),
  gradeSought: z.string().trim().min(1).max(20).optional(),
  academicYearId: z.string().uuid().nullable().optional(),
  guardian: inquiryGuardianSchema.optional(),
  source: z.enum(INQUIRY_SOURCES).optional(),
  stage: z.enum(INQUIRY_MANUAL_STAGES).optional(),
  lostReasonCode: z.enum(INQUIRY_LOST_REASON_CODES).optional(),
  lostReason: z.string().trim().min(1).max(300).optional(),
  nextFollowUpOn: isoDate.nullable().optional(),
  assignedStaffId: z.string().uuid().nullable().optional(),
  version: z.number().int().min(1),
}).strict().refine((b) => b.stage !== 'lost' || !!b.lostReasonCode || !!b.lostReason, { message: 'Say why the lead was lost', path: ['lostReasonCode'] })
  .refine((b) => !b.lostReasonCode || b.stage === 'lost', { message: 'lostReasonCode goes with stage lost', path: ['lostReasonCode'] })
  .refine((b) => !b.lostReason || b.stage === 'lost', { message: 'lostReason goes with stage lost', path: ['lostReason'] });

export const addInquiryActivitySchema = z.object({
  kind: z.enum(INQUIRY_ACTIVITY_KINDS),
  note: z.string().trim().min(1).max(1000),
  occurredOn: isoDate.optional(),
  /** Set (or with null, clear) the next follow-up date in the same write. */
  nextFollowUpOn: isoDate.nullable().optional(),
}).strict();

/**
 * One-click admission from the lead: the server builds the one-call admission
 * body from the inquiry (child, grade sought, guardian as the family's payer),
 * and these fields fill or override what the lead lacks.
 */
export const admitFromLeadSchema = z.object({
  enrollmentDate: isoDate,
  sectionId: z.string().uuid().optional(),
  /** Defaults to the grade sought. */
  gradeLevel: z.string().trim().min(1).max(10).optional(),
  dateOfBirth: isoDate.optional(),
  gender: z.enum(['male', 'female', 'other', 'prefer_not_to_say']).optional(),
  /** Join an existing family (a sibling's) instead of creating one from the guardian. */
  familyId: z.string().uuid().optional(),
}).strict();

export const admitInquirySchema = z.object({
  academicYearId: z.string().uuid(),
  /** The one-call admission body (#1259); its requestId is the inquiry id, so a retry admits once. */
  admission: admissionSchema.optional(),
  fromLead: admitFromLeadSchema.optional(),
}).strict().refine((b) => !!b.admission !== !!b.fromLead, { message: 'Send either admission (the full body) or fromLead', path: ['fromLead'] });

export type InquiryListQueryDto = z.infer<typeof inquiryListQuerySchema>;
export type CreateInquiryDto = z.infer<typeof createInquirySchema>;
export type UpdateInquiryDto = z.infer<typeof updateInquirySchema>;
export type AddInquiryActivityDto = z.infer<typeof addInquiryActivitySchema>;
export type AdmitInquiryDto = z.infer<typeof admitInquirySchema>;
export type AdmitFromLeadDto = z.infer<typeof admitFromLeadSchema>;

export const inquiryResponseSchema = z.object({
  schoolId: z.string(),
  inquiryId: z.string(),
  child: z.object({ givenName: z.string(), familyName: z.string(), dateOfBirth: z.string().optional(), gender: z.string().optional() }),
  gradeSought: z.string(),
  academicYearId: z.string().optional(),
  guardian: z.object({ name: z.string(), phone: z.string(), email: z.string().optional(), relation: z.string().optional() }),
  source: z.string(),
  stage: z.enum(INQUIRY_STAGES),
  lostReasonCode: z.enum(INQUIRY_LOST_REASON_CODES).optional(),
  lostReason: z.string().optional(),
  nextFollowUpOn: z.string().optional(),
  assignedStaffId: z.string().optional(),
  lastActivityOn: z.string().optional(),
  activityCount: z.number().int(),
  admittedStudentId: z.string().optional(),
  admittedEnrollmentId: z.string().optional(),
  admittedAt: z.string().optional(),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  updatedBy: z.string(),
  /** Send it back as `version` on the next update. */
  version: z.number().int(),
});
export type InquiryResponseDto = z.infer<typeof inquiryResponseSchema>;

/** `hasMore` and `lastEvaluatedKey` (the next `cursor`) come only with a paged read. */
export const inquiryListResponseSchema = z.object({
  items: z.array(inquiryResponseSchema),
  hasMore: z.boolean().optional(),
  lastEvaluatedKey: z.string().optional(),
});
export type InquiryListResponseDto = z.infer<typeof inquiryListResponseSchema>;

export const inquiryActivityResponseSchema = z.object({
  schoolId: z.string(),
  inquiryId: z.string(),
  activityId: z.string(),
  kind: z.string(),
  note: z.string(),
  occurredOn: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
  /** The author's display name when it was written; absent on older rows and public-form entries. */
  createdByName: z.string().optional(),
});
export type InquiryActivityResponseDto = z.infer<typeof inquiryActivityResponseSchema>;

export const inquiryActivityListResponseSchema = z.object({ items: z.array(inquiryActivityResponseSchema) });
export type InquiryActivityListResponseDto = z.infer<typeof inquiryActivityListResponseSchema>;

export const inquirySummaryResponseSchema = z.object({
  total: z.number().int(),
  byStage: z.record(z.number().int()),
  bySource: z.record(z.number().int()),
  followUpsDue: z.number().int(),
  /** YYYY-MM-DD, the school-local day the oldest inquiry still open was recorded; absent when none is open. */
  oldestOpenCreatedOn: z.string().optional(),
  /** Admitted out of every inquiry that reached an end (admitted or lost); null before any did. */
  conversionRate: z.number().nullable(),
});
export type InquirySummaryResponseDto = z.infer<typeof inquirySummaryResponseSchema>;

export const admitInquiryResponseSchema = z.object({
  inquiry: inquiryResponseSchema,
  admission: admissionResponseSchema,
  /**
   * True when the guardian was built from the lead (fromLead): they are added
   * with pickup off, and the office confirms who may collect the child.
   */
  guardianPickupToConfirm: z.boolean(),
});
export type AdmitInquiryResponseDto = z.infer<typeof admitInquiryResponseSchema>;

/**
 * #1938 — the school's public inquiry link. Staff make, rotate or revoke it
 * (`/academics/inquiries/public-link`, behind `acadInquiryPublicLink`); the
 * token is shown once, only its hash is kept. Families open
 * `/public-inquiries/{token}` without signing in: GET shows the school name and
 * grades, POST records an inquiry with source `website`.
 */
export const inquiryPublicLinkStatusSchema = z.object({
  active: z.boolean(),
  createdAt: z.string().optional(),
  lastRotatedAt: z.string().optional(),
  grades: z.array(z.string()).optional(),
});
export type InquiryPublicLinkStatusDto = z.infer<typeof inquiryPublicLinkStatusSchema>;

export const inquiryPublicLinkCreatedSchema = z.object({
  /** Shown only in this answer: 43 characters, base64url. */
  token: z.string(),
  path: z.string(),
  grades: z.array(z.string()),
});
export type InquiryPublicLinkCreatedDto = z.infer<typeof inquiryPublicLinkCreatedSchema>;

export const publicInquiryFormSchema = z.object({
  schoolName: z.string(),
  grades: z.array(z.string()),
  addressLines: z.array(z.string()).optional(),
  phone: z.string().optional(),
  color: z.string().optional(),
  calendarSystem: z.enum(['gregorian', 'bikram_sambat']).optional(),
});
export type PublicInquiryFormDto = z.infer<typeof publicInquiryFormSchema>;

export const publicInquirySubmitSchema = z.object({
  child: z.object({
    givenName: z.string().trim().min(1).max(80),
    familyName: z.string().trim().min(1).max(80),
    dateOfBirth: isoDate.optional(),
  }).strict(),
  gradeSought: z.string().trim().min(1).max(20),
  guardian: inquiryGuardianSchema,
  note: z.string().trim().min(1).max(1000).optional(),
  /** Hidden field: people leave it empty; a filled one is dropped without saying so. */
  website: z.string().max(200).optional(),
  /** Milliseconds the form was open before sending; under 3 s is dropped without saying so. */
  elapsedMs: z.number().int().min(0).max(86_400_000).optional(),
}).strict();
export type PublicInquirySubmitDto = z.infer<typeof publicInquirySubmitSchema>;
