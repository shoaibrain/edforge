/**
 * #1625 (ADR guardian-contact) — Ed-Fi Contact and StudentContactAssociation.
 *
 * A Contact is one adult per tenant; a StudentContactAssociation holds the
 * facts about that adult and one child. `Student.guardians[]` stays as a read
 * projection of both, each row carrying `contactId`.
 */
import { z } from 'zod';
import { addressSchema } from '../common';
import { guardianLinkStatusSchema, guardianRelationshipSchema } from './student.schema';

export const contactPhoneSchema = z.object({
  telephoneNumber: z.string(),
  telephoneNumberType: z.enum(['mobile', 'home', 'work']).optional(),
  orderOfPriority: z.number().int().min(1),
});
export type ContactPhoneDto = z.infer<typeof contactPhoneSchema>;

export const contactEmailSchema = z.object({
  electronicMailAddress: z.string(),
  primaryEmailAddressIndicator: z.boolean(),
});
export type ContactEmailDto = z.infer<typeof contactEmailSchema>;

/** One child of the contact, as the association records it. */
export const contactStudentAssociationSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  gradeLevel: z.string().optional(),
  guardianId: z.string(),
  relation: guardianRelationshipSchema,
  isPrimary: z.boolean(),
  legalGuardian: z.boolean(),
  canPickup: z.boolean(),
  contactRestricted: z.boolean(),
  portalAccess: guardianLinkStatusSchema,
});
export type ContactStudentAssociationDto = z.infer<typeof contactStudentAssociationSchema>;

/**
 * A contact as the read routes return it. `source: 'projection'` marks a
 * guardian not yet back-filled into a Contact row: it has `key` but no
 * `contactId`, and is listed so no guardian disappears before the backfill.
 */
export const contactResponseSchema = z.object({
  key: z.string(),
  source: z.enum(['contact', 'projection']),
  contactId: z.string().optional(),
  contactUniqueId: z.string().optional(),
  firstName: z.string(),
  middleName: z.string().optional(),
  lastSurname: z.string(),
  phones: z.array(contactPhoneSchema),
  emails: z.array(contactEmailSchema),
  address: addressSchema.optional(),
  occupation: z.string().optional(),
  employer: z.string().optional(),
  loginUserId: z.string().optional(),
  contactMasked: z.boolean(),
  studentAssociations: z.array(contactStudentAssociationSchema),
  familyIds: z.array(z.string()),
  version: z.number().int().min(0),
});
export type ContactResponseDto = z.infer<typeof contactResponseSchema>;

export const CONTACT_LIST_MODES = ['list', 'candidateMatches'] as const;

/** GET /academics/schools/:schoolId/contacts */
export const contactListQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  familyId: z.string().uuid().optional(),
  missingPhone: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  portalLink: z.enum(['linked', 'unlinked']).optional(),
  mode: z.enum(CONTACT_LIST_MODES).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});
export type ContactListQueryDto = z.infer<typeof contactListQuerySchema>;

/** Distinct contacts sharing a phone or email: possible duplicates or siblings' parent, for the school to confirm by linking. */
export const contactCandidateMatchSchema = z.object({
  reason: z.enum(['phone', 'email']),
  keys: z.array(z.string()).min(2),
});
export type ContactCandidateMatchDto = z.infer<typeof contactCandidateMatchSchema>;

export const contactListPageSchema = z.object({
  items: z.array(contactResponseSchema),
  candidateMatches: z.array(contactCandidateMatchSchema).optional(),
  hasMore: z.boolean(),
  total: z.number().int().min(0),
  lastEvaluatedKey: z.string().optional(),
});
export type ContactListPageDto = z.infer<typeof contactListPageSchema>;
