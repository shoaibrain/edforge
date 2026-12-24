/**
 * Which classes a staff member is class teacher of, in one school year (#2376).
 * GET /academics/sections/class-teachers, behind `acadClassTeacherRead`.
 */
import { z } from 'zod';

export const classTeacherClassSchema = z.object({
  /** The register classroom, else the first of the class's classrooms by name. */
  sectionId: z.string(),
  sectionName: z.string(),
  gradeLevel: z.string().optional(),
  sectionLetter: z.string().optional(),
});
export type ClassTeacherClass = z.infer<typeof classTeacherClassSchema>;

export const classTeacherItemSchema = z.object({
  staffId: z.string(),
  sections: z.array(classTeacherClassSchema),
});
export type ClassTeacherItem = z.infer<typeof classTeacherItemSchema>;

export const classTeachersResponseSchema = z.object({
  /** Null when no year was named and the school has no current one. */
  academicYearId: z.string().nullable(),
  items: z.array(classTeacherItemSchema),
});
export type ClassTeachersResponse = z.infer<typeof classTeachersResponseSchema>;
