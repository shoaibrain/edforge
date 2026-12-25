/**
 * CORE-11.B02 (LC-13) — deleting a student is refused while any section
 * enrollment is active. The check used `Limit: 1` with a filter, which reads
 * one row before filtering and so missed an active row behind an inactive
 * one; it now reads until it finds one, in the caller's tenant only.
 */
import { BadRequestException } from '@nestjs/common';
import { StudentsService } from './students.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin', jwtToken: 'j', role: 'TenantAdmin' } as never;
const cursor = (n: number) => Buffer.from(JSON.stringify({ k: n })).toString('base64');

function build(pages: Array<{ items: unknown[]; lastEvaluatedKey?: string }>, history: unknown[] = []) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ studentId: 's1', primarySchoolId: 'school-1', status: 'active' }),
    queryGSI: jest.fn(),
    updateItem: jest.fn().mockResolvedValue({}),
  };
  for (const p of pages) ddb.queryGSI.mockResolvedValueOnce(p);
  const svc = Object.create(StudentsService.prototype) as StudentsService;
  const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
  const enrollmentService = { getStudentEnrollmentHistory: jest.fn().mockResolvedValue(history), withdrawStudent: jest.fn().mockResolvedValue({}) };
  const identityClient = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  Object.assign(svc, { enrollmentService, identityClient, dynamoDBClient: ddb, logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() }, eventsService: noop, auditLogger: noop });
  return { svc, ddb, enrollmentService };
}

describe('deleteStudent active-section guard (CORE-11.B02)', () => {
  it('finds an active enrollment on a later page and refuses', async () => {
    const { svc, ddb } = build([{ items: [], lastEvaluatedKey: cursor(1) }, { items: [{ isActive: true }] }]);
    await expect(svc.deleteStudent('s1', ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(2);
    expect(ddb.queryGSI.mock.calls[1][10]).toEqual({ k: 1 });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('filters by the caller\'s tenant (the index key is the bare student id)', async () => {
    const { svc, ddb } = build([{ items: [{ isActive: true }] }]);
    await svc.deleteStudent('s1', ctx).catch(() => undefined);
    expect(ddb.queryGSI.mock.calls[0][5]).toBe('isActive = :isActive AND tenantId = :tenantId');
    expect(ddb.queryGSI.mock.calls[0][6]).toEqual({ ':isActive': true, ':tenantId': T });
    expect(ddb.queryGSI.mock.calls[0][8]).not.toBe(1);
  });

  it('with no active enrollment on any page, the student is deactivated', async () => {
    const { svc, ddb } = build([{ items: [], lastEvaluatedKey: cursor(1) }, { items: [] }]);
    await svc.deleteStudent('s1', ctx).catch(() => undefined);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(2);
    expect(ddb.updateItem).toHaveBeenCalled();
  });

  it('ends each open year enrollment through the withdrawal path, then deactivates', async () => {
    const history = [
      { schoolId: 'sc1', academicYearId: 'y1', status: 'enrolled', entryDate: '2020-01-01' },
      { schoolId: 'sc1', academicYearId: 'y0', status: 'withdrawn', entryDate: '2019-01-01' },
    ];
    const { svc, ddb, enrollmentService } = build([{ items: [] }], history);
    await svc.deleteStudent('s1', ctx);
    expect(enrollmentService.withdrawStudent).toHaveBeenCalledTimes(1);
    const [school, year, student, dto] = enrollmentService.withdrawStudent.mock.calls[0];
    expect([school, year, student]).toEqual(['sc1', 'y1', 's1']);
    expect(dto.exitWithdrawTypeDescriptor).toBe('Other');
    expect(dto.withdrawalDate >= '2020-01-01').toBe(true);
    expect(ddb.updateItem).toHaveBeenCalled();
  });

  it('never dates the withdrawal before the entry date', async () => {
    const { svc, enrollmentService } = build([{ items: [] }], [{ schoolId: 'sc1', academicYearId: 'y1', status: 'enrolled', entryDate: '2999-01-01' }]);
    await svc.deleteStudent('s1', ctx);
    expect(enrollmentService.withdrawStudent.mock.calls[0][3].withdrawalDate).toBe('2999-01-01');
  });

  it('raises the version, so an edit page opened before cannot save over it', async () => {
    const { svc, ddb } = build([{ items: [] }]);
    await svc.deleteStudent('s1', ctx);
    expect(ddb.updateItem.mock.calls[0][3]).toContain('#version = if_not_exists(#version, :zero) + :inc');
  });
});
