/**
 * ACAD-5.B10 (#1260.2–.4) — boarding, transport route, parents' names on the
 * student, and the last grade passed on a transfer-in enrollment: written on
 * create and PATCH, returned, and validated.
 */
import { createStudentSchema, createEnrollmentSchema, updateStudentSchema } from '@aibrains/shared-types';
import { createStudentDtoToEntity, studentEntityToDto, updateStudentDtoToEntity } from '../common/mappers/student.mapper';
import { enrollmentEntityToDto } from '../common/mappers/enrollment.mapper';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const SCHOOL = '0b3c7d9e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const YEAR = '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0';
const STUDENT = '2d5e9f1a-3b4c-4d5e-8f60-91a2b3c4d5e6';
const fields = { residency: 'boarder' as const, transportRouteId: 'Route 3 (Lagankhel)', fatherName: 'Hari Rai', motherName: 'Sita Rai' };
const base = { schoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', gender: 'female' as const, currentGradeLevel: '3' };

describe('student fields (5.B10)', () => {
  it('the schemas accept the fields on create and PATCH, and refuse an unknown residency', () => {
    expect(createStudentSchema.safeParse({ ...base, ...fields }).success).toBe(true);
    expect(updateStudentSchema.safeParse({ residency: 'day_scholar', fatherName: 'Hari Rai' }).success).toBe(true);
    expect(createStudentSchema.safeParse({ ...base, residency: 'hostel' }).success).toBe(false);
  });

  it('create, PATCH and the response carry them', () => {
    const entity = createStudentDtoToEntity({ ...base, ...fields } as never);
    expect(entity).toMatchObject(fields);
    expect(updateStudentDtoToEntity({ residency: 'day_scholar', motherName: ' Gita Rai ' } as never)).toEqual({ residency: 'day_scholar', motherName: 'Gita Rai' });
    const dto = studentEntityToDto({ ...entity, studentId: STUDENT, tenantId: 't', createdAt: 'x', updatedAt: 'x' } as never);
    expect(dto).toMatchObject(fields);
  });

  it('lastGradePassed is accepted on a create body and returned on the enrollment', () => {
    expect(createEnrollmentSchema.safeParse({ studentId: STUDENT, schoolId: SCHOOL, academicYearId: YEAR, gradeLevel: '4', enrollmentType: 'transfer', enrollmentDate: '2026-05-01', lastGradePassed: '3' }).success).toBe(true);
    expect(enrollmentEntityToDto({ enrollmentId: 'e', studentId: STUDENT, lastGradePassed: '3' } as never)).toMatchObject({ lastGradePassed: '3' });
  });

  describe('POST /enrollments with lastGradePassed', () => {
    function build() {
      const putItem = jest.fn().mockResolvedValue(undefined);
      const ddb: any = {
        getClient: jest.fn().mockResolvedValue({}),
        getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('STUDENT#') ? { studentId: STUDENT, firstName: 'Asha', lastName: 'Rai', status: 'pending', primarySchoolId: SCHOOL } : undefined)),
        putItem, updateItem: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      };
      const identity: any = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }]) };
      const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isStudentInScope: () => true };
      const svc = new EnrollmentService(ddb, identity, dataScope, { publishEnrollmentCompleted: jest.fn().mockResolvedValue(undefined) } as never, {} as never, new AcademicAuditService(ddb as never));
      svc.financeWebhooks = { send: jest.fn() } as never;
      return { svc, putItem };
    }
    const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
    const dto = (enrollmentType: string) => ({ studentId: STUDENT, schoolId: SCHOOL, academicYearId: YEAR, gradeLevel: '4', enrollmentType, enrollmentDate: '2026-05-01', lastGradePassed: '3' }) as never;

    it('a transfer-in stores it', async () => {
      const { svc, putItem } = build();
      await svc.createEnrollment(dto('transfer'), ctx);
      expect(putItem.mock.calls[0][1]).toMatchObject({ lastGradePassed: '3', enrollmentType: 'transfer' });
    });

    it('any other enrollment type is LAST_GRADE_PASSED_TRANSFER_ONLY', async () => {
      const { svc, putItem } = build();
      await expect(svc.createEnrollment(dto('new'), ctx)).rejects.toMatchObject({ response: { code: 'LAST_GRADE_PASSED_TRANSFER_ONLY' } });
      expect(putItem).not.toHaveBeenCalled();
    });
  });
});
