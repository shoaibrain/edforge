/**
 * ACAD-5.B08 (#1259, ADR-08) — one-call admission:
 * `POST /academics/schools/:schoolId/years/:yearId/admissions`. The student
 * (with guardians), the year's StudentSchoolAssociation and the family
 * membership are written in one transaction, or nothing is.
 */
import { z } from 'zod';
import { createStudentSchema } from '../academics/student.schema';
import { createFamilySchema, familyPrimaryContactSchema } from '../academics/family.schema';
import { createEnrollmentSchema } from './enrollment.schema';

/** The year's enrollment: `POST /academics/enrollments` without the ids the path and the student supply. */
export const admissionEnrollmentSchema = createEnrollmentSchema.omit({ studentId: true, schoolId: true, academicYearId: true });

/** Join an existing family of the school, or create one, in the same transaction. */
export const admissionFamilySchema = z.union([
  z.object({ familyId: z.string().uuid(), relationshipNote: z.string().max(200).optional() }).strict(),
  z.object({ create: createFamilySchema.omit({ schoolId: true, payerContactId: true }).extend({ primaryContact: familyPrimaryContactSchema }), relationshipNote: z.string().max(200).optional() }).strict(),
]);

export const admissionSchema = z
  .object({
    /**
     * A stable id for this admission, chosen by the client. A retry with the
     * same id returns the admission already made instead of making another.
     */
    requestId: z.string().uuid().optional(),
    /** A new student. Its `schoolId` must be the path's school. */
    student: createStudentSchema.optional(),
    /** Re-enroll this returning student (ACAD-5.B04) instead of creating one. */
    reEnrollStudentId: z.string().uuid().optional(),
    enrollment: admissionEnrollmentSchema,
    family: admissionFamilySchema.optional(),
    /** Admit a new student although the duplicate check found a likely match. */
    confirmNewStudent: z.boolean().optional(),
  })
  .refine((a) => !!a.student !== !!a.reEnrollStudentId, {
    message: 'Give either student (a new student) or reEnrollStudentId (a returning one)',
    path: ['student'],
  });

export type AdmissionDto = z.infer<typeof admissionSchema>;

export const admissionResponseSchema = z.object({
  studentId: z.string().uuid(),
  studentNumber: z.string(),
  enrollmentId: z.string().uuid(),
  familyId: z.string().uuid().optional(),
  /** `re-enrolled` when `reEnrollStudentId` was given. */
  outcome: z.enum(['admitted', 're-enrolled']),
});

export type AdmissionResponseDto = z.infer<typeof admissionResponseSchema>;
