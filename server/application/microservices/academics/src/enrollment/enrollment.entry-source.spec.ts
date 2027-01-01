/**
 * Finance pro-rates a mid-year joiner only from an enrollment row that says it
 * was an admission or a transfer (Sprint 2 verification N1). Rows written
 * before the field existed, and imported rows, carry no such marker.
 */
import { EnrollmentService } from './enrollment.service';
import * as issued from '../issued-documents/issued-documents.service';
import { FinanceWebhooks } from './finance-webhooks';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const TENANT = 'tenant-1';
const FROM = 'school-from';
const TO = 'school-to';
const STUDENT = 'student-1';
const YEAR = 'year-1';

const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function harness(existing: Record<string, unknown> | null = null) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: unknown, key: string) => {
      if (key === EntityKeyBuilder.student(STUDENT)) {
        return { studentId: STUDENT, primarySchoolId: TO, status: 'active', firstName: 'A', lastName: 'B' };
      }
      return existing;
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
  const http = { post: jest.fn().mockResolvedValue({}) };
  const service = new EnrollmentService(ddb as any, http as any, dataScope as any, events as any, {} as any, new AcademicAuditService(ddb as any));
  (service as any).identityClient = { getTenantTimezone: jest.fn().mockResolvedValue(null),
    getAcademicYears: jest.fn().mockResolvedValue([
      { yearId: YEAR, status: 'active', startDate: '2026-01-01', endDate: '2099-12-31' },
    ]),
  };
  service.financeWebhooks = new FinanceWebhooks(http as any, { INTERNAL_API_KEY: 'key' });
  return { service, ddb, http };
}

/** Every enrollment row the service wrote, by put or in a transaction. */
function writtenEnrollments(ddb: ReturnType<typeof harness>['ddb']): Array<Record<string, any>> {
  const puts = ddb.putItem.mock.calls.map((c: unknown[]) => c[1] as Record<string, any>);
  const transacted = ddb.transactWrite.mock.calls.flatMap((c: unknown[]) =>
    ((c[1] as Array<{ Put?: { Item: Record<string, any> } }>) ?? []).map(i => i.Put?.Item).filter(Boolean),
  ) as Array<Record<string, any>>;
  return [...puts, ...transacted].filter(item => item?.entityType === 'ENROLLMENT');
}

describe('enrollment entry source', () => {
  it('an admission is marked, and finance is told it was one', async () => {
    const { service, ddb, http } = harness();
    await service
      .createEnrollment({ studentId: STUDENT, schoolId: TO, academicYearId: YEAR, gradeLevel: '5', enrollmentDate: '2026-06-01' } as any, ctx)
      .catch(() => undefined);

    expect(writtenEnrollments(ddb)).toEqual([expect.objectContaining({ entrySource: 'admission', enrollmentType: 'new' })]);
    const webhook = http.post.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('/internal/webhooks/enrollment-completed'));
    expect(webhook?.[1]).toMatchObject({ entrySource: 'admission' });
  });

  it('an enrollment created as a transfer is marked a transfer', async () => {
    const { service, ddb } = harness();
    await service
      .createEnrollment({ studentId: STUDENT, schoolId: TO, academicYearId: YEAR, gradeLevel: '5', enrollmentType: 'transfer' } as any, ctx)
      .catch(() => undefined);

    expect(writtenEnrollments(ddb)).toEqual([expect.objectContaining({ entrySource: 'transfer' })]);
  });

  it('a school-to-school transfer marks the destination enrollment a transfer', async () => {
    const { service, ddb } = harness({
      tenantId: TENANT, studentId: STUDENT, schoolId: FROM, academicYearId: YEAR, status: 'enrolled', gradeLevel: '5', studentName: 'A B',
    });
    await service
      .transferStudent(FROM, YEAR, STUDENT, { toSchoolId: TO, newSchoolId: TO, effectiveDate: '2026-11-01', reason: 'moved' } as any, ctx)
      .catch(() => undefined);

    expect(writtenEnrollments(ddb)).toEqual(
      expect.arrayContaining([expect.objectContaining({ schoolId: TO, enrollmentType: 'transfer', entrySource: 'transfer' })]),
    );
  });
});

describe('an enrollment changes the student record, so it raises its version', () => {
  const bumped = (ddb: ReturnType<typeof harness>['ddb']) =>
    ddb.updateItem.mock.calls.filter((c: unknown[]) => String(c[3]).includes('#version = if_not_exists(#version, :zero) + :inc'));

  it('on enrollment', async () => {
    const { service, ddb } = harness();
    await service
      .createEnrollment({ studentId: STUDENT, schoolId: TO, academicYearId: YEAR, gradeLevel: '6', enrollmentDate: '2026-06-01' } as any, ctx)
      .catch(() => undefined);
    expect(bumped(ddb)).toHaveLength(1);
  });

  it('on an imported enrollment', async () => {
    const { service, ddb } = harness();
    await service
      .createEnrollmentForImport({ studentId: STUDENT, studentName: 'A B', schoolId: TO, gradeLevel: '6', year: { yearId: YEAR, startDate: '2026-01-01', endDate: '2099-12-31' }, context: ctx, sharedClient: {} } as any)
      .catch(() => undefined);
    expect(bumped(ddb)).toHaveLength(1);
  });
});

describe('admitting a student again retires the leaving certificate the school gave', () => {
  const retire = () => jest.spyOn(issued, 'retireLeavingCertificate').mockResolvedValue(undefined);
  afterEach(() => jest.restoreAllMocks());

  it('on enrollment', async () => {
    const spy = retire();
    const { service } = harness();
    await service
      .createEnrollment({ studentId: STUDENT, schoolId: TO, academicYearId: YEAR, gradeLevel: '6', enrollmentDate: '2026-06-01' } as any, ctx)
      .catch(() => undefined);
    expect(spy).toHaveBeenCalledWith(expect.anything(), expect.anything(), ctx, TO, STUDENT);
  });

  it('on an admission committed elsewhere', async () => {
    const spy = retire();
    const { service } = harness();
    await service.announceEnrollment(
      { enrollmentId: 'e-1', studentId: STUDENT, schoolId: TO, academicYearId: YEAR, gradeLevel: '6', entryDate: '2026-06-01' } as any,
      { firstName: 'A', lastName: 'B' },
      { yearId: YEAR, startDate: '2026-01-01', endDate: '2099-12-31' } as any,
      ctx,
    );
    expect(spy).toHaveBeenCalledWith(expect.anything(), expect.anything(), ctx, TO, STUDENT);
  });
});
