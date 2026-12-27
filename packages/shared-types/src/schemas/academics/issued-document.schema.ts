/**
 * #1858 B3 + B5 — certificates the school issues for a student: the transfer
 * certificate, the character certificate and the bonafide (study)
 * certificate. Each issue gets the school's next serial number for that kind
 * and Bikram Sambat year (`TC-2083-0001`), and its PDF is stored once and
 * never changed. A lost paper is reissued as a numbered duplicate of the same
 * serial; a wrong one is revoked with a reason, and the row stays.
 */
import { z } from 'zod';
import { dateSchema, isoDateSchema } from '../common';
import { staffRoleSchema } from '../identity/staff.schema';

export const ISSUED_DOCUMENT_TYPES = ['transfer_certificate', 'character_certificate', 'bonafide_certificate', 'grade_sheet', 'transcript'] as const;
export const issuedDocumentTypeSchema = z.enum(ISSUED_DOCUMENT_TYPES);
export type IssuedDocumentType = z.infer<typeof issuedDocumentTypeSchema>;

/** The serial prefix per kind: `TC-2083-0001`. */
export const ISSUED_DOCUMENT_SERIAL_PREFIX: Record<IssuedDocumentType, string> = {
  transfer_certificate: 'TC',
  character_certificate: 'CC',
  bonafide_certificate: 'BC',
  grade_sheet: 'GS',
  transcript: 'TR',
};

/** #1858 B7 — the kinds printed from published results rather than from the issuer's words. */
export const RESULT_DOCUMENT_TYPES: ReadonlySet<IssuedDocumentType> = new Set(['grade_sheet', 'transcript']);

export const issuedDocumentQuerySchema = z.object({ schoolId: z.string().uuid() });
export type IssuedDocumentQueryDto = z.infer<typeof issuedDocumentQuerySchema>;

const line = (max: number) => z.string().trim().min(1).max(max);

export const issueDocumentSchema = z.object({
  documentType: issuedDocumentTypeSchema,
  /** The date printed on the paper; defaults to today in the school's time zone. */
  issuedOn: dateSchema.optional(),
  /** TC: the student's last day at the school. */
  leavingDate: dateSchema.optional(),
  /** TC: why the student left, in the school's words. */
  leavingReason: line(200).optional(),
  /** TC and character certificate: the grade the student last attended; defaults to the current grade. */
  lastGradeLevel: line(40).optional(),
  /** TC and character certificate: conduct, in the school's words ("Good"). */
  conduct: line(100).optional(),
  /** Bonafide certificate: what the paper is for ("bank account", "scholarship"). */
  purpose: line(200).optional(),
  /** Replaces the default statement with the school's own wording. */
  statement: line(1000).optional(),
  remarks: line(500).optional(),
  /** TC: a school leader's reason for issuing over unpaid or unreadable fees. */
  duesOverrideReason: z.string().trim().min(10).max(300).optional(),
  /** Grade-sheet: the published terminal result card it prints. */
  resultCardId: z.string().uuid().optional(),
}).strict()
  .refine((v) => v.documentType !== 'transfer_certificate' || (v.leavingDate !== undefined && v.leavingReason !== undefined),
    { message: 'A transfer certificate needs the leaving date and reason', path: ['leavingDate'] })
  .refine((v) => v.documentType === 'transfer_certificate' || (v.leavingDate === undefined && v.leavingReason === undefined),
    { message: 'Only a transfer certificate has a leaving date and reason', path: ['leavingDate'] })
  .refine((v) => v.documentType === 'transfer_certificate' || v.duesOverrideReason === undefined,
    { message: 'Only a transfer certificate checks fees', path: ['duesOverrideReason'] })
  .refine((v) => v.documentType !== 'bonafide_certificate' || v.conduct === undefined,
    { message: 'A bonafide certificate has no conduct line', path: ['conduct'] })
  .refine((v) => v.documentType === 'bonafide_certificate' || v.purpose === undefined,
    { message: 'Only a bonafide certificate has a purpose', path: ['purpose'] })
  .refine((v) => (v.documentType === 'grade_sheet') === (v.resultCardId !== undefined),
    { message: 'A grade-sheet needs the result card, and only a grade-sheet takes one', path: ['resultCardId'] })
  .refine((v) => !RESULT_DOCUMENT_TYPES.has(v.documentType) || (v.conduct === undefined && v.lastGradeLevel === undefined),
    { message: 'A grade-sheet or transcript prints from the published results: no conduct or grade line', path: ['conduct'] });
export type IssueDocumentDto = z.infer<typeof issueDocumentSchema>;

export const reissueDocumentSchema = z.object({ reason: line(300) }).strict();
export type ReissueDocumentDto = z.infer<typeof reissueDocumentSchema>;

export const revokeDocumentSchema = z.object({ reason: line(300) }).strict();
export type RevokeDocumentDto = z.infer<typeof revokeDocumentSchema>;

export const issuedDocumentResponseSchema = z.object({
  issuedDocumentId: z.string().uuid(),
  studentId: z.string().uuid(),
  schoolId: z.string().uuid(),
  documentType: issuedDocumentTypeSchema,
  serialNumber: z.string(),
  issuedOn: dateSchema,
  /** The original's id and the duplicate's number (1, 2, ...) on a reissue. */
  duplicateOf: z.string().uuid().optional(),
  duplicateNumber: z.number().int().positive().optional(),
  reissueReason: z.string().optional(),
  /** scanning: stored, virus scan not finished; ready: downloadable; quarantined: the scan refused it. */
  status: z.enum(['scanning', 'ready', 'quarantined']),
  /** SHA-256 of the stored PDF, hex. */
  sha256: z.string(),
  revoked: z.object({ at: isoDateSchema, by: z.string(), reason: z.string() }).optional(),
  issuedAt: isoDateSchema,
  issuedBy: z.string(),
});
export type IssuedDocumentResponseDto = z.infer<typeof issuedDocumentResponseSchema>;

export const issuedDocumentListSchema = z.object({ items: z.array(issuedDocumentResponseSchema) });
export type IssuedDocumentListDto = z.infer<typeof issuedDocumentListSchema>;

export const issuedDocumentDownloadSchema = z.object({ downloadUrl: z.string(), expiresIn: z.number().int() });
export type IssuedDocumentDownloadDto = z.infer<typeof issuedDocumentDownloadSchema>;

/** #1858 B6 — the most cards one request prints (about eleven A4 sheets). */
export const ID_CARDS_MAX = 100;

/** A card was lost: cancel it and print a new one, for the chosen holders only. */
const replaceLost = z.enum(['true', 'false']).transform((v) => v === 'true').optional();

/** #1858 B6: student ID cards for a classroom, as a PDF. */
export const idCardsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  replace: replaceLost,
  /** Comma-separated student ids: print only these. */
  students: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).min(1).max(ID_CARDS_MAX))
    .optional(),
  /** `sheet`: nine cards to an A4 page, backs mirrored for duplex; `single`: one card-sized page per side. */
  layout: z.enum(['sheet', 'single']).default('sheet'),
  /** Printed as "Valid until"; default the end of the classroom's academic year. */
  validUntil: dateSchema.optional(),
});
export type IdCardsQueryDto = z.infer<typeof idCardsQuerySchema>;

/** #1777: staff ID cards for a school, as a PDF; active staff of the school unless chosen. */
export const staffIdCardsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  replace: replaceLost,
  /** Comma-separated staff ids: print only these. */
  staff: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).min(1).max(ID_CARDS_MAX))
    .optional(),
  /** Only staff with this role. */
  role: staffRoleSchema.optional(),
  layout: z.enum(['sheet', 'single']).default('sheet'),
  /** Printed as "Valid until"; default the end of the school's current academic year. */
  validUntil: dateSchema.optional(),
});
export type StaffIdCardsQueryDto = z.infer<typeof staffIdCardsQuerySchema>;

/** #1782: admit cards for one classroom sitting a school exam, as a PDF. */
export const admitCardsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  replace: replaceLost,
  sectionId: z.string().uuid(),
  /** Comma-separated student ids: print only these. */
  students: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).min(1).max(ID_CARDS_MAX))
    .optional(),
});
export type AdmitCardsQueryDto = z.infer<typeof admitCardsQuerySchema>;

export const SEAT_PLAN_MAX_ROOMS = 50;

/**
 * #1782: an exam seat plan across the chosen rooms, as a PDF. With `date`,
 * only the grades sitting a paper that day; without it, every grade of the exam.
 */
export const seatPlanQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Comma-separated room (location) ids, filled in this order. */
  rooms: z
    .string()
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).min(1).max(SEAT_PLAN_MAX_ROOMS)),
  date: dateSchema.optional(),
  /** Seats in every room; default each room's recorded capacity. */
  seatsPerRoom: z.coerce.number().int().min(1).max(500).optional(),
});
export type SeatPlanQueryDto = z.infer<typeof seatPlanQuerySchema>;

export const examRoutineQuerySchema = z.object({ schoolId: z.string().uuid() });
export type ExamRoutineQueryDto = z.infer<typeof examRoutineQuerySchema>;

export const INVIGILATION_MAX_STAFF = 200;

/**
 * #1782: an invigilation duty roster for an exam's dated sittings, as a PDF.
 * Duties go to the chosen staff, or every active teacher at the school.
 */
export const invigilationRosterQuerySchema = z
  .object({
    schoolId: z.string().uuid(),
    /** Comma-separated room (location) ids staffed at every sitting. */
    rooms: z
      .string()
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
      .pipe(z.array(z.string().uuid()).min(1).max(SEAT_PLAN_MAX_ROOMS)),
    /** Comma-separated staff ids; default every active teacher. */
    staff: z
      .string()
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
      .pipe(z.array(z.string().uuid()).min(1).max(INVIGILATION_MAX_STAFF))
      .optional(),
    perRoom: z.coerce.number().int().min(1).max(5).default(1),
    /** Only sittings on or after this date. */
    from: dateSchema.optional(),
    /** Only sittings on or before this date. */
    to: dateSchema.optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from must not be after to', path: ['to'] });
export type InvigilationRosterQueryDto = z.infer<typeof invigilationRosterQuerySchema>;

/** #1932 C1.5 — print a classroom's grade-sheets for one exam, a batch at a time. One issue takes ~5.5 s on prod, so 5 stays under API Gateway's 29 s. */
export const GRADE_SHEET_BATCH_MAX = 5;
export const bulkGradeSheetsSchema = z.object({
  examId: z.string().uuid(),
  /** How many new sheets this call may issue (each issue renders and stores a PDF). */
  limit: z.number().int().min(1).max(GRADE_SHEET_BATCH_MAX).default(GRADE_SHEET_BATCH_MAX),
}).strict();
export type BulkGradeSheetsDto = z.infer<typeof bulkGradeSheetsSchema>;

export interface BulkGradeSheetsResponseDto {
  issued: Array<{ studentId: string; issuedDocumentId: string; serialNumber: string }>;
  alreadyIssued: number;
  skipped: Array<{ studentId: string; code: string }>;
  /** Members still without a sheet after this call (0 when the class is done). */
  remaining: number;
}

/** #1932 C1.5: the classroom's already-issued grade-sheets as one PDF, a window of the roster at a time (a response has to stay under the 6 MB Lambda limit). */
export const GRADE_SHEETS_PDF_MAX = 10;
export const classGradeSheetsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  examId: z.string().uuid(),
  /** Position in the classroom's roster order where this window starts. */
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(GRADE_SHEETS_PDF_MAX).default(GRADE_SHEETS_PDF_MAX),
});
export type ClassGradeSheetsQueryDto = z.infer<typeof classGradeSheetsQuerySchema>;

/** #2386 — the paper kinds the public check can name: issued documents plus the printed cards. */
export const CHECKABLE_PAPER_TYPES = [...ISSUED_DOCUMENT_TYPES, 'student_id_card', 'staff_id_card', 'admit_card', 'invoice', 'receipt', 'statement', 'credit_note'] as const;
export type CheckablePaperType = (typeof CHECKABLE_PAPER_TYPES)[number];

/**
 * #2386 — what `GET /tenants/verify/{token}` answers, for anyone holding the
 * paper, signed out. Only what the checker needs to tie the paper in their
 * hand to its holder (owner's ruling, 23 Dec): never the full name, grades,
 * birth date, photo, class or contacts. `revoked` = withdrawn by the school or
 * replaced by a newer print; `expired` = past its last valid day. A paper that does not
 * match answers one neutral 404 with no fields.
 */
export const paperCheckAnswerSchema = z.object({
  status: z.enum(['valid', 'revoked', 'expired']),
  schoolName: z.string(),
  documentType: z.enum(CHECKABLE_PAPER_TYPES),
  /** The serial or card number printed on the paper; absent on papers printed before #2386. */
  paperNumber: z.string().optional(),
  /** First name and family initial, shortened by the server ("Sita T."); absent on older papers. */
  holderName: z.string().optional(),
}).strict();
export type PaperCheckAnswerDto = z.infer<typeof paperCheckAnswerSchema>;
