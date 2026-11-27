/**
 * The school roster (GSI1, TENANT#{tid}#SCHOOL#{schoolId}) moves with the
 * student's school. It used to be written only at student creation, so a
 * transferred student stayed on the old school's roster and was missing from
 * the new one (Sprint 1 review A8 / N3).
 */
import { EnrollmentService } from './enrollment.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const TENANT = 'tenant-1';
const FROM = 'school-from';
const TO = 'school-to';
const STUDENT = 'student-1';
const YEAR = 'year-1';

const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function harness() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({
      tenantId: TENANT,
      studentId: STUDENT,
      schoolId: FROM,
      academicYearId: YEAR,
      status: 'enrolled',
      gradeLevel: '5',
      studentName: 'A B',
    }),
    updateItem: jest.fn().mockResolvedValue({}),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    getTableName: () => 'edforge-academics-basic',
    query: jest.fn().mockResolvedValue({ items: [] }),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school' }),
    isStudentInScope: jest.fn().mockReturnValue(true),
    checkStudentInScope: jest.fn().mockResolvedValue(true),
  };
  const events = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
  const identity = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active', startDate: '2026-01-01', endDate: '2026-12-31' }]) };
  const service = new EnrollmentService(ddb as any, identity as any, dataScope as any, events as any, {} as any, new AcademicAuditService(ddb as any));
  return { service, ddb };
}

/** The update made on the student row: an UpdateItem, or an Update in a transaction (a transfer, CORE-11.B02). */
function studentUpdate(ddb: ReturnType<typeof harness>['ddb']) {
  const call = ddb.updateItem.mock.calls.find((c: unknown[]) => c[2] === EntityKeyBuilder.student(STUDENT));
  if (call) return { expression: call[3] as string, values: call[4] as Record<string, unknown> };
  const items = ddb.transactWrite.mock.calls.flatMap((c: unknown[]) => c[1] as Array<{ Update?: { Key: { entityKey: string }; UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> } }>);
  const update = items.map((i) => i.Update).find((u) => u?.Key.entityKey === EntityKeyBuilder.student(STUDENT));
  if (!update) throw new Error('no update on the student row');
  return { expression: update.UpdateExpression, values: update.ExpressionAttributeValues };
}

describe('the school roster follows the student (GSI1)', () => {
  it('a transfer moves the student onto the destination school roster in the same write', async () => {
    const { service, ddb } = harness();
    await service
      .transferStudent(FROM, YEAR, STUDENT, { newSchoolId: TO, effectiveDate: '2026-11-01', reason: 'moved' } as any, ctx)
      .catch(() => undefined);

    const u = studentUpdate(ddb);
    expect(u.expression).toContain('primarySchoolId = :schoolId');
    expect(u.expression).toContain('gsi1pk = :gsi1pk');
    expect(u.values[':schoolId']).toBe(TO);
    expect(u.values[':gsi1pk']).toBe(GSIKeyBuilder.schoolScope(TENANT, TO));
  });

  describe('createEnrollment', () => {
    const enrolAt = async (primarySchoolId: string) => {
      const { ddb, service } = harness();
      ddb.getItem.mockImplementation(async (_c: unknown, _t: unknown, key: string) =>
        key === EntityKeyBuilder.student(STUDENT)
          ? { studentId: STUDENT, primarySchoolId, status: 'active', firstName: 'A', lastName: 'B' }
          : null,
      );
      (service as any).identityClient = {
        getAcademicYears: jest.fn().mockResolvedValue([
          { yearId: YEAR, status: 'active', startDate: '2026-01-01', endDate: '2026-12-31' },
        ]),
      };
      await service
        .createEnrollment({ studentId: STUDENT, schoolId: TO, academicYearId: YEAR, gradeLevel: '5', enrollmentDate: '2026-06-01' } as any, ctx)
        .catch(() => undefined);
      return studentUpdate(ddb);
    };

    it('enrolling at a new school moves the student onto its roster', async () => {
      const u = await enrolAt(FROM);
      expect(u.values[':schoolId']).toBe(TO);
      expect(u.values[':gsi1pk']).toBe(GSIKeyBuilder.schoolScope(TENANT, TO));
    });

    it('enrolling at the same school leaves the roster key alone', async () => {
      const u = await enrolAt(TO);
      expect(u.expression).not.toContain('gsi1pk');
    });
  });
});
