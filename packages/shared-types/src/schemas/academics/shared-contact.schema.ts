/**
 * ACAD-6.B02 (#1261.2, ADR-09) — one guardian shared by siblings (Ed-Fi
 * Contact). A school links the guardian rows of different students as the
 * same person; the rows then carry `contactUniqueId`, and one edit reaches
 * every linked row. Linking is always an explicit choice: a shared phone is
 * never taken as the same person.
 */
import { z } from 'zod';
import { guardianSchema } from './student.schema';

export const SHARED_CONTACT_MAX_MEMBERS = 20;

const contactMemberSchema = z.object({
  studentId: z.string().uuid(),
  guardianId: z.string().uuid(),
});

/** POST /academics/schools/:schoolId/contacts — link guardian rows as one person. */
export const linkSharedContactSchema = z.object({
  members: z.array(contactMemberSchema).min(2).max(SHARED_CONTACT_MAX_MEMBERS),
});
export type LinkSharedContactDto = z.infer<typeof linkSharedContactSchema>;

const nullable = <T extends z.ZodTypeAny>(s: T) => s.nullable().optional();

/**
 * PATCH /academics/schools/:schoolId/contacts/:contactUniqueId — the person's
 * own details, written on every linked guardian row. `null` clears an
 * optional field. Per-child fields (relationship, roles, pickup, portal) stay
 * on each row.
 */
export const updateSharedContactSchema = z.object({
  firstName: guardianSchema.shape.firstName.optional(),
  lastName: guardianSchema.shape.lastName.optional(),
  email: nullable(guardianSchema.shape.email.unwrap()),
  phone: nullable(guardianSchema.shape.phone.unwrap()),
  phoneType: nullable(guardianSchema.shape.phoneType.unwrap()),
  alternatePhone: nullable(guardianSchema.shape.alternatePhone.unwrap()),
  occupation: nullable(guardianSchema.shape.occupation.unwrap()),
  employer: nullable(guardianSchema.shape.employer.unwrap()),
  address: nullable(guardianSchema.shape.address.unwrap()),
}).refine((v) => Object.keys(v).length > 0, { message: 'Name at least one field to change' });
export type UpdateSharedContactDto = z.infer<typeof updateSharedContactSchema>;

/** The shared guardian as the link and edit routes return it: names and the linked children, no contact detail. */
export const sharedContactResponseSchema = z.object({
  contactUniqueId: z.string(),
  schoolId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  members: z.array(z.object({
    studentId: z.string(),
    guardianId: z.string(),
    relationship: z.string(),
    studentFirstName: z.string(),
    studentLastName: z.string(),
  })),
  /** Guardian rows this call wrote. */
  updated: z.number().int(),
});
export type SharedContactResponseDto = z.infer<typeof sharedContactResponseSchema>;
