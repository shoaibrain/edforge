/**
 * CORE-5.B06 (GP-01 rank 6) — an injected DynamoDB error during scope
 * resolution is 503 SCOPE_UNAVAILABLE for every row-scoped role, never an
 * empty scope, and it is counted. A refusal stays 403.
 */
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { DataScopeService } from './data-scope.service';
import type { RequestContext } from '../entities';

const ctx = { userId: 'u1', tenantId: 't1', role: 'StandardUser', jwtToken: 'j', email: 'u@example.test', emailVerified: true } as RequestContext;
const throttled = Object.assign(new Error('Rate exceeded'), { name: 'ProvisionedThroughputExceededException' });

function build(role: string | null, fail: 'queryGSI' | 'query' | 'getClient' = 'queryGSI') {
  const dynamo: Record<string, jest.Mock> = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    getItem: jest.fn().mockResolvedValue(null),
  };
  dynamo[fail].mockRejectedValue(throttled);
  const identity = { getUserRole: jest.fn().mockResolvedValue(role ? { role, staffId: 'staff-1' } : null) };
  return Object.assign(new DataScopeService(identity as never, dynamo as never), { dynamo });
}

describe('scope errors are 503, never an empty scope (CORE-5.B06)', () => {
  let out: jest.SpyInstance;
  beforeEach(() => { out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true); });
  afterEach(() => { out.mockRestore(); });

  it.each([
    ['Parent', 'query'],
    ['Student', 'queryGSI'],
    ['Teacher', 'queryGSI'],
  ] as const)('%s: an injected DynamoDB error (%s) → 503 SCOPE_UNAVAILABLE, counted', async (role, fail) => {
    const err = await build(role, fail).resolveScope('u1', 'school-1', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: 'SCOPE_UNAVAILABLE' });
    const metric = out.mock.calls.map(([line]) => String(line)).find((l) => l.includes('ScopeUnavailable'));
    expect(metric).toBeDefined();
    expect(JSON.parse(metric!)).toMatchObject({ role, service: 'academics' });
  });

  it('a failed client vend → 503', async () => {
    await expect(build('Parent', 'getClient').resolveScope('u1', 'school-1', ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a failure is not cached: the next call reads again', async () => {
    const svc = build('Parent', 'query');
    await expect(svc.resolveScope('u1', 'school-1', ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
    svc.dynamo.query.mockResolvedValue({ items: [{ studentId: 's1', userId: 'u1' }], hasMore: false });
    svc.dynamo.getItem.mockResolvedValue({ studentId: 's1', primarySchoolId: 'school-1', guardians: [{ guardianId: 'g', userId: 'u1' }] });
    await expect(svc.resolveScope('u1', 'school-1', ctx)).resolves.toMatchObject({ studentIds: ['s1'] });
  });

  it('no role at the school is still 403', async () => {
    await expect(build(null).resolveScope('u1', 'school-1', ctx)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
