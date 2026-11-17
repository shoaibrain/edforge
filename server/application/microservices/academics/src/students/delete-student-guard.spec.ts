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

function build(pages: Array<{ items: unknown[]; lastEvaluatedKey?: string }>) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ studentId: 's1', primarySchoolId: 'school-1', status: 'active' }),
    queryGSI: jest.fn(),
    updateItem: jest.fn().mockResolvedValue({}),
  };
  for (const p of pages) ddb.queryGSI.mockResolvedValueOnce(p);
  const svc = Object.create(StudentsService.prototype) as StudentsService;
  const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
  Object.assign(svc, { dynamoDBClient: ddb, logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() }, eventsService: noop, auditLogger: noop });
  return { svc, ddb };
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
});
