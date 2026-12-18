/**
 * ACAD-8.B09 (#1260.5) — a student's documents: the photo, the birth
 * certificate and the transfer certificate (or another document), stored
 * privately. A certificate's number is Ed-Fi's
 * `issuerDocumentIdentificationCode` on the student's identification
 * document; for a birth certificate it is the birth certificate number.
 */
import { z } from 'zod';
import { isoDateSchema } from '../common';
import { DOCUMENT_MAX_BYTES, documentFileNameSchema } from './document-catalog.schema';

export const STUDENT_DOCUMENT_TYPES = ['photo', 'birth_certificate', 'transfer_certificate', 'guardian_id', 'admission_form', 'medical', 'counselor_note', 'other'] as const;
export const studentDocumentTypeSchema = z.enum(STUDENT_DOCUMENT_TYPES);
export type StudentDocumentType = z.infer<typeof studentDocumentTypeSchema>;

/** The catalog's id for a student document type; `other` is `student_other` there. */
export const studentDocumentCatalogId = (t: StudentDocumentType): 'photo' | 'birth_certificate' | 'transfer_certificate' | 'guardian_id' | 'admission_form' | 'medical' | 'counselor_note' | 'student_other' =>
  t === 'other' ? 'student_other' : t;

export const STUDENT_DOCUMENT_CONTENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;

export const studentDocumentQuerySchema = z.object({ schoolId: z.string().uuid() });

/** #1777 — GET /academics/students/:studentId/photo?schoolId=&size=96&v= */
export const studentPhotoQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** `96`: the 96px copy the scanner made; without it, a redirect to the full photo. */
  size: z.enum(['96']).optional(),
  /** The photo's version (its document id); naming the current one makes the answer cacheable for good. */
  v: z.string().max(64).optional(),
}).strict();
export type StudentPhotoQueryDto = z.infer<typeof studentPhotoQuerySchema>;
export type StudentDocumentQueryDto = z.infer<typeof studentDocumentQuerySchema>;

export const addStudentDocumentSchema = z.object({
  documentType: studentDocumentTypeSchema,
  fileName: documentFileNameSchema,
  fileType: z.enum(STUDENT_DOCUMENT_CONTENT_TYPES),
  fileSize: z.number().int().positive().max(DOCUMENT_MAX_BYTES),
  issuerDocumentIdentificationCode: z.string().trim().min(1).max(60).optional(),
  documentTitle: z.string().trim().min(1).max(255).optional(),
}).refine((v) => v.documentType !== 'photo' || v.fileType.startsWith('image/'), { message: 'A photo is an image', path: ['fileType'] })
  .refine((v) => v.documentType !== 'photo' || v.issuerDocumentIdentificationCode === undefined, { message: 'A photo has no number', path: ['issuerDocumentIdentificationCode'] });
export type AddStudentDocumentDto = z.infer<typeof addStudentDocumentSchema>;

export const studentDocumentResponseSchema = z.object({
  documentId: z.string().uuid(),
  studentId: z.string().uuid(),
  schoolId: z.string().uuid(),
  documentType: studentDocumentTypeSchema,
  fileName: z.string(),
  fileType: z.string(),
  fileSize: z.number().int(),
  issuerDocumentIdentificationCode: z.string().optional(),
  documentTitle: z.string().optional(),
  /** pending: awaiting upload; scanning: uploaded, virus scan not finished; ready: clean; quarantined: scan refused it. */
  status: z.enum(['pending', 'scanning', 'ready', 'quarantined']),
  uploadedAt: isoDateSchema,
  uploadedBy: z.string(),
  /** Signed for two minutes, only on a ready document. */
  downloadUrl: z.string().optional(),
  /** #1850 — present and true while the document is on legal hold: it cannot be removed, and the retention sweep never deletes it. */
  legalHold: z.literal(true).optional(),
  /** #1845 — the document this one replaced (that one is removed and can be restored within the recycle window). */
  replacesDocumentId: z.string().uuid().optional(),
});
export type StudentDocumentResponseDto = z.infer<typeof studentDocumentResponseSchema>;

export const addStudentDocumentResponseSchema = z.object({
  document: studentDocumentResponseSchema,
  uploadUrl: z.string(),
  uploadExpiresIn: z.number().int(),
});
export type AddStudentDocumentResponseDto = z.infer<typeof addStudentDocumentResponseSchema>;

/**
 * #1850 — PUT .../documents/:documentId/legal-hold (TenantAdmin or Principal).
 * Placing a hold needs a reason; it is kept in the audit log.
 */
export const studentDocumentLegalHoldSchema = z.object({
  legalHold: z.boolean(),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict().refine((v) => !v.legalHold || v.reason !== undefined, { message: 'Give a reason for the legal hold', path: ['reason'] });
export type StudentDocumentLegalHoldDto = z.infer<typeof studentDocumentLegalHoldSchema>;

export const studentDocumentListSchema = z.object({ items: z.array(studentDocumentResponseSchema) });
export type StudentDocumentListDto = z.infer<typeof studentDocumentListSchema>;
