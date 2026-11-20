/**
 * CORE-5.B01 (XM-05): jobs act on a signed job context, not the operator's
 * JWT. The job runs with no operator token at all; a revoked actor or a
 * tampered context is refused.
 */
import { ForbiddenException, Logger } from '@nestjs/common';
import { JobRunner } from './job-runner';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const ENV = { JOB_CONTEXT_KEY: 'k'.repeat(64) };
const GRANT = { scope: 'guardian:provision', schoolId: S, roles: ['Principal', 'VicePrincipal'] };

function runner(identityRows: Record<string, Record<string, unknown>>) {
  const jobClient = { tag: 'tenant-session' };
  const ddb = { getClientForJob: jest.fn().mockResolvedValue(jobClient) };
  const r = new JobRunner(ddb as never, { env: ENV, readIdentity: async (_t, key) => identityRows[key] });
  return { r, ddb, jobClient };
}
const code = async (p: Promise<unknown>) => {
  const e = await p.catch((x) => x);
  expect(e).toBeInstanceOf(ForbiddenException);
  return (e as ForbiddenException).getResponse() as { code: string; reason: string };
};

beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

describe('JobRunner (CORE-5.B01)', () => {
  const principal = { [`USER#u1#ROLE#${S}`]: { role: 'Principal', isActive: true } };

  it('a job runs with no operator token: the client is a session tagged with the job\'s tenant', async () => {
    const { r, ddb, jobClient } = runner(principal);
    const signed = r.issue({ tenantId: T, userId: 'u1' }, ['guardian:provision']);
    expect(signed).not.toHaveProperty('jwtToken');
    const { ctx, client } = await r.authorise(JSON.parse(JSON.stringify(signed)), GRANT);
    expect(ctx).toMatchObject({ tenantId: T, actorUserId: 'u1' });
    expect(client).toBe(jobClient);
    expect(ddb.getClientForJob).toHaveBeenCalledWith(T);
  });

  it('an active TenantAdmin needs no school role', async () => {
    const { r } = runner({ 'USER#admin': { globalRole: 'TenantAdmin', status: 'active' } });
    await expect(r.authorise(r.issue({ tenantId: T, userId: 'admin' }, ['guardian:provision']), GRANT)).resolves.toBeDefined();
  });

  it.each([
    ['deactivated', { role: 'Principal', isActive: false }],
    ['expired', { role: 'Principal', isActive: true, expiresAt: '2020-01-01T00:00:00.000Z' }],
    ['now a Teacher', { role: 'Teacher', isActive: true }],
  ])('an actor whose role was %s since the job was queued is refused', async (_n, row) => {
    const { r, ddb } = runner({ [`USER#u1#ROLE#${S}`]: row });
    const res = await code(r.authorise(r.issue({ tenantId: T, userId: 'u1' }, ['guardian:provision']), GRANT));
    expect(res.code).toBe('JOB_ACTOR_REVOKED');
    expect(ddb.getClientForJob).not.toHaveBeenCalled();
  });

  it('a suspended TenantAdmin with no school role is refused', async () => {
    const { r } = runner({ 'USER#admin': { globalRole: 'TenantAdmin', status: 'suspended' } });
    expect((await code(r.authorise(r.issue({ tenantId: T, userId: 'admin' }, ['guardian:provision']), GRANT))).code).toBe('JOB_ACTOR_REVOKED');
  });

  it('a tampered context, one for another tenant, or one without the scope is refused before anything is read', async () => {
    const { r, ddb } = runner(principal);
    const signed = r.issue({ tenantId: T, userId: 'u1' }, ['guardian:provision']);
    expect(await code(r.authorise({ ...signed, actorUserId: 'someone-else' }, GRANT))).toEqual({ code: 'JOB_CONTEXT_REFUSED', reason: 'tampered' });
    expect(await code(r.authorise({ ...signed, tenantId: 'other' }, GRANT))).toEqual({ code: 'JOB_CONTEXT_REFUSED', reason: 'tampered' });
    expect(await code(r.authorise(r.issue({ tenantId: T, userId: 'u1' }, ['other:scope']), GRANT))).toEqual({ code: 'JOB_CONTEXT_REFUSED', reason: 'scope' });
    expect(ddb.getClientForJob).not.toHaveBeenCalled();
  });

  it('without a key configured, nothing can be issued or run', async () => {
    const r = new JobRunner({} as never, { env: {}, readIdentity: async () => undefined });
    expect(() => r.issue({ tenantId: T, userId: 'u1' }, ['x'])).toThrow('no-key');
  });
});
