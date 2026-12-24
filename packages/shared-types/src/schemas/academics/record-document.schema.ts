/**
 * #1847 (D6) — staff, school and vehicle documents: appointment letters, ID
 * and qualification copies, licences, the school's registration, tax
 * registration and agreements, a vehicle's inspection, insurance and permit. Same storage, scan and audit as student
 * documents; who may add and read each kind is the D0 catalog. A kind marked
 * `expires` may carry an expiry date, and the school's admins see what
 * expires soon (`GET /academics/school-documents/expiring`).
 */
import { z } from 'zod';
import { isoDateSchema } from '../common';
import {
  DOCUMENT_CONTENT_TYPES, DOCUMENT_MAX_BYTES, DOCUMENT_TYPE_CATALOG, documentFileNameSchema, documentTypesFor,
  type DocumentOwnerType, type DocumentTypeId,
} from './document-catalog.schema';

export const RECORD_DOCUMENT_OWNER_TYPES = ['staff', 'school', 'vehicle'] as const;
export type RecordDocumentOwnerType = (typeof RECORD_DOCUMENT_OWNER_TYPES)[number];

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const recordDocumentQuerySchema = z.object({ schoolId: z.string().uuid() });
export type RecordDocumentQueryDto = z.infer<typeof recordDocumentQuerySchema>;

/** The body for one owner type: only that owner's kinds; a number or expiry only where the kind has one. */
export function addRecordDocumentSchemaFor(ownerType: Extract<DocumentOwnerType, RecordDocumentOwnerType>) {
  const kinds = documentTypesFor(ownerType) as [DocumentTypeId, ...DocumentTypeId[]];
  return z.object({
    documentType: z.enum(kinds),
    fileName: documentFileNameSchema,
    fileType: z.enum(DOCUMENT_CONTENT_TYPES),
    fileSize: z.number().int().positive().max(DOCUMENT_MAX_BYTES),
    issuerDocumentIdentificationCode: z.string().trim().min(1).max(60).optional(),
    documentTitle: z.string().trim().min(1).max(255).optional(),
    expiresOn: ymd.optional(),
  }).strict()
    .refine((v) => !DOCUMENT_TYPE_CATALOG[v.documentType].systemIssued, { message: 'This kind is written by the system', path: ['documentType'] })
    .refine((v) => !DOCUMENT_TYPE_CATALOG[v.documentType].imageOnly || v.fileType.startsWith('image/'), { message: 'This kind is an image', path: ['fileType'] })
    .refine((v) => DOCUMENT_TYPE_CATALOG[v.documentType].hasNumber || v.issuerDocumentIdentificationCode === undefined, { message: 'This kind has no number', path: ['issuerDocumentIdentificationCode'] })
    .refine((v) => DOCUMENT_TYPE_CATALOG[v.documentType].expires || v.expiresOn === undefined, { message: 'This kind has no expiry date', path: ['expiresOn'] });
}
export const addStaffDocumentSchema = addRecordDocumentSchemaFor('staff');
export const addSchoolDocumentSchema = addRecordDocumentSchemaFor('school');
export const addVehicleDocumentSchema = addRecordDocumentSchemaFor('vehicle');
export type AddRecordDocumentDto =
  | z.infer<typeof addStaffDocumentSchema>
  | z.infer<typeof addSchoolDocumentSchema>
  | z.infer<typeof addVehicleDocumentSchema>;

export const recordDocumentResponseSchema = z.object({
  documentId: z.string().uuid(),
  ownerType: z.enum(RECORD_DOCUMENT_OWNER_TYPES),
  /** The staff id, the vehicle id, or the school id for a school document. */
  ownerId: z.string(),
  schoolId: z.string().uuid(),
  documentType: z.string(),
  fileName: z.string(),
  fileType: z.string(),
  fileSize: z.number().int(),
  issuerDocumentIdentificationCode: z.string().optional(),
  documentTitle: z.string().optional(),
  expiresOn: z.string().optional(),
  status: z.enum(['pending', 'scanning', 'ready', 'quarantined']),
  uploadedAt: isoDateSchema,
  uploadedBy: z.string(),
  /** Signed for two minutes, only on a ready document. */
  downloadUrl: z.string().optional(),
});
export type RecordDocumentResponseDto = z.infer<typeof recordDocumentResponseSchema>;

export const addRecordDocumentResponseSchema = z.object({
  document: recordDocumentResponseSchema,
  uploadUrl: z.string(),
  uploadExpiresIn: z.number().int(),
});
export type AddRecordDocumentResponseDto = z.infer<typeof addRecordDocumentResponseSchema>;

export const recordDocumentListSchema = z.object({ items: z.array(recordDocumentResponseSchema) });
export type RecordDocumentListDto = z.infer<typeof recordDocumentListSchema>;

/** Covers the first warning, 60 days before a paper runs out (#2388). */
export const EXPIRING_DEFAULT_DAYS = 60;
export const EXPIRING_MAX_DAYS = 120;

export const EXPIRY_WARN_STAGES = ['expired', '30', '60', 'later'] as const;
export type ExpiryWarnStage = (typeof EXPIRY_WARN_STAGES)[number];

export const expiringDocumentsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  withinDays: z.coerce.number().int().min(0).max(EXPIRING_MAX_DAYS).optional(),
});
export type ExpiringDocumentsQueryDto = z.infer<typeof expiringDocumentsQuerySchema>;

export const expiringDocumentSchema = z.object({
  documentId: z.string().uuid(),
  ownerType: z.enum(RECORD_DOCUMENT_OWNER_TYPES),
  ownerId: z.string(),
  documentType: z.string(),
  documentTitle: z.string().optional(),
  expiresOn: z.string(),
  /** Already past its expiry date (in the school's time zone). */
  expired: z.boolean(),
  /** The staff member's name, or the school's; absent when the lookup failed. */
  ownerName: z.string().optional(),
  /** Which warning the paper is in: past its date, within 30 days, within 60, or further off. */
  warnStage: z.enum(EXPIRY_WARN_STAGES),
});
export type ExpiringDocumentDto = z.infer<typeof expiringDocumentSchema>;

export const expiringDocumentsResponseSchema = z.object({
  schoolId: z.string(),
  /** Every document expiring on or before this date (expired ones included), soonest first. */
  through: z.string(),
  items: z.array(expiringDocumentSchema),
});
export type ExpiringDocumentsResponseDto = z.infer<typeof expiringDocumentsResponseSchema>;
