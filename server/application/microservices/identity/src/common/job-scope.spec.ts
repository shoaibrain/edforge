/**
 * CORE-5.B08 — inside a verified job, identity's `getClient` vends a session
 * tagged with the job's tenant (no caller token) and refuses any other
 * tenant; outside one it vends from the caller's token as before.
 */
import { ForbiddenException } from '@nestjs/common';
import { TenantClientCache } from '@app/auth/tenant-client-cache';
import { DynamoDBClientService } from './services/dynamodb-client.service';
import { jobTenant, runAsJob } from './job-scope';

describe('job scope (CORE-5.B08)', () => {
  let get: jest.SpyInstance;
  let getForTenant: jest.SpyInstance;
  const ddb = new DynamoDBClientService();

  beforeEach(() => {
    get = jest.spyOn(TenantClientCache.prototype, 'get').mockResolvedValue('from-token' as never);
    getForTenant = jest.spyOn(TenantClientCache.prototype, 'getForTenant').mockResolvedValue('for-tenant' as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('outside a job: the caller\'s token', async () => {
    expect(jobTenant()).toBeUndefined();
    await expect(ddb.getClient('t1', 'jwt')).resolves.toBe('from-token');
    expect(getForTenant).not.toHaveBeenCalled();
  });

  it('inside a job: a session for the job\'s tenant, never the token path', async () => {
    await expect(runAsJob('t1', () => ddb.getClient('t1', ''))).resolves.toBe('for-tenant');
    expect(getForTenant).toHaveBeenCalledWith('t1');
    expect(get).not.toHaveBeenCalled();
  });

  it('inside a job: another tenant is refused', async () => {
    await expect(runAsJob('t1', () => ddb.getClient('t2', ''))).rejects.toBeInstanceOf(ForbiddenException);
    expect(getForTenant).not.toHaveBeenCalled();
  });

  it('the scope ends with the job', async () => {
    await runAsJob('t1', async () => expect(jobTenant()).toBe('t1'));
    expect(jobTenant()).toBeUndefined();
  });
});
