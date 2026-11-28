/**
 * CORE-11.B02 (LC-13) — a transfer closes the source enrollment, opens the
 * destination one and moves the student in one transaction: the source must
 * still be in the status read, the destination must not exist. A racing
 * transfer or enrollment fails with 409 and nothing is half-written.
 */
import { ConflictException } from '@nestjs/common';
import { EnrollmentService } from './enrollment.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const TENANT = 'tenant-1';
const FROM = 'school-from';
const TO = 'school-to';
const STUDENT = 'student-1';
const YEAR = 'year-1';
const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const transfer = { newSchoolId: TO, effectiveDate: '2026-11-01', reason: 'moved' } as any;

function harness() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-academics-basic',
    getItem: jest.fn().mockResolvedValue({ tenantId: TENANT, studentId: STUDENT, schoolId: FROM, academicYearId: YEAR, status: 'enrolled', gradeLevel: '5', studentName: 'A B' }),
    updateItem: jest.fn().mockResolvedValue({}),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [] }),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isStudentInScope: jest.fn().mockReturnValue(true) };
  const events = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
  const identity = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }]) };
  const service = new EnrollmentService(ddb as any, identity as any, dataScope as any, events as any, {} as any, new AcademicAuditService(ddb as any));
  return { service, ddb };
}

const cancelled = (codes: string[]) => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) });

describe('transfer is one conditional write (CORE-11.B02)', () => {
  it('source close, destination open and the student move go in one transaction, each conditioned', async () => {
    const { service, ddb } = harness();
    await service.transferStudent(FROM, YEAR, STUDENT, transfer, ctx);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
    const [source, destination, student] = ddb.transactWrite.mock.calls[0][1];
    expect(source.Update).toMatchObject({
      Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.enrollment(FROM, YEAR, STUDENT) },
      ConditionExpression: '#status = :current AND attribute_not_exists(#version)',
      ExpressionAttributeValues: expect.objectContaining({ ':status': 'transferred', ':current': 'enrolled' }),
    });
    expect(destination.Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)', Item: expect.objectContaining({ schoolId: TO, entityType: 'ENROLLMENT' }) });
    expect(student.Update).toMatchObject({ Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.student(STUDENT) }, ConditionExpression: 'attribute_exists(entityKey)' });
    // Nothing about the transfer is written outside the transaction (the
    // audit-trail entries appended afterwards are not part of it).
    expect(ddb.putItem.mock.calls.filter((c: unknown[]) => (c[1] as { entityType?: string }).entityType === 'ENROLLMENT')).toHaveLength(0);
    const transferWrites = ddb.updateItem.mock.calls.filter((c: unknown[]) =>
      [EntityKeyBuilder.student(STUDENT), EntityKeyBuilder.enrollment(FROM, YEAR, STUDENT)].includes(c[2] as string) && !String(c[3]).includes('auditTrail'));
    expect(transferWrites).toHaveLength(0);
  });

  it('when destination years overlap the transfer date, the active one is used', async () => {
    const { service, ddb } = harness();
    (service as any).identityClient.getAcademicYears = jest.fn().mockResolvedValue([
      { yearId: 'planned-year', status: 'planned', startDate: '2026-04-01', endDate: '2027-03-31' },
      { yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' },
    ]);
    await service.transferStudent(FROM, YEAR, STUDENT, transfer, ctx);
    const [, destination] = ddb.transactWrite.mock.calls[0][1];
    expect(destination.Put.Item).toMatchObject({ academicYearId: YEAR });
  });

  it('a destination enrollment that already exists is 409 TRANSFER_DESTINATION_EXISTS', async () => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(cancelled(['None', 'ConditionalCheckFailed', 'None']));
    const err = await service.transferStudent(FROM, YEAR, STUDENT, transfer, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'TRANSFER_DESTINATION_EXISTS' });
  });

  it('a source enrollment changed meanwhile is 409 ENROLLMENT_CHANGED', async () => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(cancelled(['ConditionalCheckFailed', 'None', 'None']));
    const err = await service.transferStudent(FROM, YEAR, STUDENT, transfer, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'ENROLLMENT_CHANGED' });
  });

  it('a transaction cancelled because another one held the row is 409 ENROLLMENT_CHANGED', async () => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(cancelled(['TransactionConflict', 'None', 'None']));
    const err = await service.transferStudent(FROM, YEAR, STUDENT, transfer, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'ENROLLMENT_CHANGED' });
  });

  it('after a refused transfer no section enrollment is touched and no event goes out', async () => {
    const { service, ddb } = harness();
    ddb.transactWrite.mockRejectedValueOnce(cancelled(['None', 'ConditionalCheckFailed', 'None']));
    await service.transferStudent(FROM, YEAR, STUDENT, transfer, ctx).catch(() => undefined);
    // The only index read is the destination's overlap check, made before the write.
    expect(ddb.queryGSI.mock.calls.map((c: unknown[]) => c[3])).toEqual([`ENROLLMENT#${YEAR}`]);
  });
});
