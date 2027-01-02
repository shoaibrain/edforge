/**
 * GET /academics/exams/:examId/admit-cards/status?schoolId= (#2689): the
 * classrooms whose admit cards (testing tickets) have been printed.
 */
import { z } from 'zod';

export const admitCardPrintStatusSchema = z.object({
  printed: z.array(z.object({ sectionId: z.string(), students: z.number().int(), printedAt: z.string() })),
  /** Students with a printed card, each counted once. */
  students: z.number().int(),
});
export type AdmitCardPrintStatusDto = z.infer<typeof admitCardPrintStatusSchema>;
