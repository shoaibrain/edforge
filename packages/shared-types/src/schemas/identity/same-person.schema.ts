import { z } from 'zod';

/**
 * The admin's answer to "is this the same person?". A create that matches an
 * existing record is refused (409 `SAME_PERSON_UNANSWERED`, with `candidates`)
 * until each candidate's id is listed here.
 */
/** One existing record that could be the person a create is about to add. */
export const samePersonCandidateSchema = z.object({
  kind: z.enum(['staff', 'login']),
  id: z.string(),
  linkedId: z.string().optional(),
  archived: z.boolean().optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  birthDate: z.string().optional(),
  staffCode: z.string().optional(),
  matchedOn: z.array(z.enum(['email', 'phone', 'name_birth_date', 'staff_code', 'name', 'unnamed_login'])),
});
export type SamePersonCandidateDto = z.infer<typeof samePersonCandidateSchema>;

export const samePersonAnswerSchema = z.object({
  differentFrom: z.array(z.string().uuid()).max(100),
}).strict();
export type SamePersonAnswer = z.infer<typeof samePersonAnswerSchema>;

/** Where an existing login can be the answer: `sameAs` says it is this person, and it is linked, not copied. */
export const samePersonLinkSchema = samePersonAnswerSchema.extend({ sameAs: z.string().uuid().optional() }).strict();
export type SamePersonLink = z.infer<typeof samePersonLinkSchema>;
