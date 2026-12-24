import { z } from 'zod';
import { createPaginatedResponseSchema } from '../common';
import { duplicateCandidateGroupSchema, duplicateCandidateStudentSchema } from './student.schema';

/**
 * `POST /academics/students/duplicate-candidates/dismiss` — "not the same
 * student". The pair is unordered and is left out of the candidates from then
 * on. Staged behind `acadDuplicateDismiss`; leaders only.
 */
export const duplicateDismissSchema = z.object({
  schoolId: z.string().uuid(),
  studentIds: z.array(z.string().uuid()).length(2)
    .refine(([a, b]) => a !== b, 'studentIds must name two different students'),
});
export type DuplicateDismissDto = z.infer<typeof duplicateDismissSchema>;

export const duplicateDismissResponseSchema = z.object({
  schoolId: z.string().uuid(),
  /** Sorted, whatever order the request named them in. */
  studentIds: z.tuple([z.string().uuid(), z.string().uuid()]),
  dismissedAt: z.string(),
});
export type DuplicateDismissResponseDto = z.infer<typeof duplicateDismissResponseSchema>;

/**
 * With `acadDuplicateDismiss` on, each candidate also carries its class
 * section and grade level for the school's current year, each left out when
 * unknown.
 */
export const duplicateCandidateWithSectionSchema = duplicateCandidateStudentSchema.extend({
  sectionName: z.string().optional(),
  gradeLevel: z.string().optional(),
});
export type DuplicateCandidateWithSectionDto = z.infer<typeof duplicateCandidateWithSectionSchema>;

export const duplicateCandidateGroupWithSectionSchema = duplicateCandidateGroupSchema.extend({
  students: z.array(duplicateCandidateWithSectionSchema).min(2),
});
export type DuplicateCandidateGroupWithSectionDto = z.infer<typeof duplicateCandidateGroupWithSectionSchema>;

export const duplicateCandidatesWithSectionResponseSchema = createPaginatedResponseSchema(duplicateCandidateGroupWithSectionSchema);
export type DuplicateCandidatesWithSectionResponseDto = z.infer<typeof duplicateCandidatesWithSectionResponseSchema>;
