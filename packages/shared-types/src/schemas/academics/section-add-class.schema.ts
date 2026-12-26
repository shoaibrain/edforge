import { z } from 'zod';

/**
 * POST /academics/sections?mode=add-class — a whole class (grade and section
 * letter) in one save, with the subjects and subject teachers of another class
 * of the same grade. Everything is saved or nothing is. Sending the same
 * `requestId` again returns the first answer.
 */
const sectionLetterSchema = z.string().trim().max(10).regex(/^[\p{L}\p{N}]+( [\p{L}\p{N}]+)*$/u, 'Letters and numbers only');

export const addClassSchema = z.object({
  requestId: z.string().uuid(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  gradeLevel: z.string().trim().min(1).max(20),
  sectionLetter: sectionLetterSchema,
  copyFromSectionLetter: sectionLetterSchema,
  classTeacherId: z.string().uuid().optional(),
  maxEnrollment: z.number().int().min(1).max(500),
  locationId: z.string().uuid().optional(),
}).strict();
export type AddClassDto = z.infer<typeof addClassSchema>;

export interface AddClassResult {
  gradeLevel: string;
  sectionLetter: string;
  /** The classroom that takes the daily register; null when there is none. */
  registerSectionId: string | null;
  sections: Array<{ sectionId: string; courseId: string; courseName: string; primaryTeacherId?: string }>;
  replayed: boolean;
}
