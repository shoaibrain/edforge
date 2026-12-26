/**
 * GET /academics/classwork/due?schoolId=&from=&to= (#2679): a student's own
 * due work, or a guardian's children's, across classrooms. At most 42 days,
 * both ends included. Behind `acadFamilyDueWork`.
 */
import { z } from 'zod';

export const classworkDueItemSchema = z.object({
  dueDate: z.string(),
  classworkItemId: z.string(),
  sectionId: z.string(),
  title: z.string(),
  className: z.string(),
  /** Guardians only: which child. */
  studentId: z.string().optional(),
});
export type ClassworkDueItemDto = z.infer<typeof classworkDueItemSchema>;

export const classworkDueListSchema = z.object({ items: z.array(classworkDueItemSchema) });
export type ClassworkDueListDto = z.infer<typeof classworkDueListSchema>;
