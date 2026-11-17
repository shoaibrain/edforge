/**
 * CORE-10.B03 — academics' IAM failure metrics that no other spec covers: a
 * student write bound to another school, and the outbox sweep's overdue
 * time. The read-side SchoolBindingViolation, GuardianLinkFailed and
 * GuardianProvisionFailed are asserted next to their refusal tests.
 */
import { BadRequestException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { captureEmf, type EmfCapture } from '../../../../test/emf-capture';
import { StudentWriteSchoolGuard } from '../students/student-write-school.guard';
import { AcademicsOutbox } from './services/academics-outbox';

function http(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as never;
}

describe('academics IAM failure metrics (CORE-10.B03)', () => {
  let emf: EmfCapture;
  beforeEach(() => { emf = captureEmf(); });
  afterEach(() => emf.restore());

  it.each([
    ['a body school other than the authorised one', { query: { schoolId: 'school-a' }, body: { schoolId: 'school-b' } }, 'SCHOOL_MISMATCH', BadRequestException],
    ['a student of another school', { params: { id: 'st-1' }, query: { schoolId: 'school-a' }, body: {} }, 'STUDENT_OTHER_SCHOOL', ForbiddenException],
  ])('SchoolBindingViolation: %s', async (_n, req, reason, refusal) => {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue({ primarySchoolId: 'school-b' }) };
    const guard = new StudentWriteSchoolGuard(ddb as never);
    const request = { ...req, user: { userId: 'u1', tenantId: 't1', globalRole: 'TenantUser' }, headers: { authorization: 'Bearer j' } };
    await expect(guard.canActivate(http(request))).rejects.toBeInstanceOf(refusal);
    expect(emf.of('SchoolBindingViolation')).toEqual([expect.objectContaining({ Service: 'academics', route: 'student-write', reason })]);
  });

  it('a write within the authorised school records nothing', async () => {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue({ primarySchoolId: 'school-a' }) };
    const guard = new StudentWriteSchoolGuard(ddb as never);
    const request = { params: { id: 'st-1' }, query: { schoolId: 'school-a' }, body: {}, user: { userId: 'u1', tenantId: 't1', globalRole: 'TenantUser' }, headers: {} };
    await expect(guard.canActivate(http(request))).resolves.toBe(true);
    expect(emf.of('SchoolBindingViolation')).toEqual([]);
  });

  it('OutboxOverdueSeconds: every sweep reports how overdue its oldest due item is', async () => {
    const now = new Date('2026-11-17T01:00:00.000Z');
    const ddb = {
      getTableName: () => 'edforge-academics-basic',
      getSystemClient: () => ({ send: jest.fn().mockResolvedValue({ Items: [{ tenantId: 't1', entityKey: 'OUTBOX#gone', nextAttemptAt: '2026-11-17T00:55:00.000Z' }] }) }),
      getItem: jest.fn().mockResolvedValue(null),
    };
    await new AcademicsOutbox(ddb as never).sweep({}, now);
    expect(emf.of('OutboxOverdueSeconds')).toEqual([expect.objectContaining({ Service: 'academics', OutboxOverdueSeconds: 300 })]);
  });
});
