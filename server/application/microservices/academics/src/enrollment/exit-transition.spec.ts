/**
 * ACAD-QA-1 — every writer of a StudentSchoolAssociation row uses one token:
 * the exits (withdraw, transfer, no-show, year-end graduation) condition on
 * the status and the version read and bump the version; an edit conditions
 * on the version; a new association on the key. A section association a
 * cascade finds already ended keeps its end.
 */
import { ConflictException } from '@nestjs/common';
import { EnrollmentService } from './enrollment.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const YEAR = 'year-1';
const STUDENT = 'student-1';
const KEY = EntityKeyBuilder.enrollment(SCHOOL, YEAR, STUDENT);
const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const EXIT_CONDITION = '#status = :current AND #version = :expectedVersion';
const BUMP = '#version = if_not_exists(#version, :zero) + :inc';

function harness(enrollment: Record<string, unknown> = { version: 7 }) {
  const row = { tenantId: TENANT, entityKey: KEY, enrollmentId: 'e-1', studentId: STUDENT, schoolId: SCHOOL, academicYearId: YEAR, status: 'enrolled', gradeLevel: '5', entryDate: '2026-04-14', ...enrollment };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-academics-basic',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === KEY ? row : key.startsWith('STUDENT#') ? { studentId: STUDENT, status: 'active', primarySchoolId: SCHOOL } : null)),
    updateItem: jest.fn().mockResolvedValue({}),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isStudentInScope: jest.fn().mockReturnValue(true) };
  const events = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
  const identity = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active' }]) };
  const service = new EnrollmentService(ddb as any, identity as any, dataScope as any, events as any, {} as any, new AcademicAuditService(ddb as any));
  service.financeWebhooks = { send: jest.fn() } as never;
  return { service, ddb, row };
}

const associationUpdate = (ddb: ReturnType<typeof harness>['ddb']) => ddb.transactWrite.mock.calls[0][1][0].Update;
const conditionFailed = () => Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });

describe('one exit transition for every exit path (ACAD-QA-1)', () => {
  it.each([
    ['withdraw', (s: EnrollmentService) => s.withdrawStudent(SCHOOL, YEAR, STUDENT, { withdrawalDate: '2026-09-01', reason: 'Moved' } as any, ctx), 'withdrawn'],
    ['transfer', (s: EnrollmentService) => s.transferStudent(SCHOOL, YEAR, STUDENT, { newSchoolId: 'school-2', effectiveDate: '2026-09-01', reason: 'Moved' } as any, ctx), 'transferred'],
    ['no-show', (s: EnrollmentService) => s.markNoShow(SCHOOL, YEAR, STUDENT, ctx), 'withdrawn'],
  ])('%s: the status and the version read, bumped, read consistently', async (_name, exit, status) => {
    const { service, ddb } = harness();
    await exit(service);
    const update = associationUpdate(ddb);
    expect(update.Key).toEqual({ tenantId: TENANT, entityKey: KEY });
    expect(update.ConditionExpression).toBe(EXIT_CONDITION);
    expect(update.UpdateExpression).toContain(BUMP);
    expect(update.ExpressionAttributeValues).toMatchObject({ ':status': status, ':current': 'enrolled', ':expectedVersion': 7 });
    expect(ddb.getItem).toHaveBeenCalledWith(expect.anything(), TENANT, KEY, true);
  });

  it('a row written before it carried a version is guarded by its absence', async () => {
    const { service, ddb } = harness({ version: undefined });
    await service.markNoShow(SCHOOL, YEAR, STUDENT, ctx);
    expect(associationUpdate(ddb).ConditionExpression).toBe('#status = :current AND attribute_not_exists(#version)');
    expect(associationUpdate(ddb).ExpressionAttributeValues).not.toHaveProperty(':expectedVersion');
  });

  it('a lost race on the no-show is 409 ENROLLMENT_CHANGED', async () => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] }));
    const err = await service.markNoShow(SCHOOL, YEAR, STUDENT, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'ENROLLMENT_CHANGED' });
  });

  it('the year-end graduation writes the same transition, keeping its stored values', async () => {
    const { service, ddb, row } = harness();
    ddb.queryGSI.mockResolvedValueOnce({ items: [row] });
    await expect(service.closeAcademicYearEnrollments(SCHOOL, YEAR, '2027-03-31', ctx)).resolves.toEqual({ closed: 1, alreadyClosed: 0, errors: 0 });
    const [, , key, expression, values, condition] = ddb.updateItem.mock.calls[0];
    expect(key).toBe(KEY);
    expect(condition).toBe(EXIT_CONDITION);
    expect(expression).toContain(BUMP);
    expect(expression).not.toContain('withdrawalDate');
    expect(values).toMatchObject({ ':status': 'graduated', ':exitWithdrawTypeDescriptor': 'End of school year', ':endDate': '2027-03-31', ':expectedVersion': 7 });
  });
});

describe('the other writers of the association use the same token (ACAD-QA-1)', () => {
  it('an edit conditions on the version read and bumps it; a lost race is 409 ENROLLMENT_CHANGED', async () => {
    const { service, ddb } = harness();
    await service.updateEnrollment(SCHOOL, YEAR, STUDENT, { gradeLevel: '6' } as any, ctx);
    const [, , key, expression, values, condition] = ddb.updateItem.mock.calls[0];
    expect(key).toBe(KEY);
    expect(condition).toBe('(attribute_exists(entityKey)) AND #version = :expectedVersion');
    expect(expression).toContain(BUMP);
    expect(values).toMatchObject({ ':gradeLevel': '6', ':expectedVersion': 7 });

    ddb.updateItem.mockRejectedValueOnce(conditionFailed());
    const err = await service.updateEnrollment(SCHOOL, YEAR, STUDENT, { gradeLevel: '6' } as any, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'ENROLLMENT_CHANGED' });
  });

  it('the cascade ends only a section association still active, and goes on past one already ended', async () => {
    const { service, ddb } = harness();
    ddb.queryGSI.mockResolvedValueOnce({ items: [{ entityKey: 'SEC_ENROLL#a' }, { entityKey: 'SEC_ENROLL#b' }] });
    ddb.updateItem.mockImplementation(async (_c: unknown, _t: string, key: string, expression: string) => {
      if (key === 'SEC_ENROLL#a') throw conditionFailed();
      return expression;
    });
    await service.markNoShow(SCHOOL, YEAR, STUDENT, ctx);
    const ends = ddb.updateItem.mock.calls.filter((c: unknown[]) => String(c[2]).startsWith('SEC_ENROLL#'));
    expect(ends.map((c: unknown[]) => [c[2], c[5]])).toEqual([['SEC_ENROLL#a', 'isActive = :true'], ['SEC_ENROLL#b', 'isActive = :true']]);
  });
});
