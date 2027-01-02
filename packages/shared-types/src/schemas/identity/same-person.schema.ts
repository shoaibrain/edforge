import { z } from 'zod';

/**
 * The admin's answer to "is this the same person?". A create that matches an
 * existing record is refused (409 `SAME_PERSON_UNANSWERED`, with `candidates`)
 * until each candidate's id is listed here.
 */
export const samePersonAnswerSchema = z.object({
  differentFrom: z.array(z.string().uuid()).max(100),
}).strict();
export type SamePersonAnswer = z.infer<typeof samePersonAnswerSchema>;
