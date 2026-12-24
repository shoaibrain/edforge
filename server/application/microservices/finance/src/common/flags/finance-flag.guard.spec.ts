import { setAllOnTagReader } from '@app/common-utils';
import { afterEach, describe, expect, it } from '@jest/globals';
import { NotFoundException } from '@nestjs/common';
import { FinanceFlagGuard } from './finance-flag.guard';
import { financeFlagOn } from './finance-flags';

const http = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as never;
const withFlags = (finance: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance }); };

describe('finance runtime switches', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });

  it('is off when unset, unknown or warn; on for on/enforce', async () => {
    withFlags({});
    expect(await financeFlagOn('finApprovalsRead', 't-1')).toBe(false);
    for (const [v, on] of [['warn', false], ['yes', false], ['on', true], ['enforce', true]] as const) {
      withFlags({ finApprovalsRead: v });
      expect(await financeFlagOn('finApprovalsRead', 't-1')).toBe(on);
    }
  });

  it('a tenant key wins over the global key, both ways', async () => {
    withFlags({ finApprovalsRead: 'off', 'finApprovalsRead@tenant:t-1': 'on' });
    expect(await financeFlagOn('finApprovalsRead', 't-1')).toBe(true);
    expect(await financeFlagOn('finApprovalsRead', 't-2')).toBe(false);
    withFlags({ finApprovalsRead: 'on', 'finApprovalsRead@tenant:t-1': 'off' });
    expect(await financeFlagOn('finApprovalsRead', 't-1')).toBe(false);
    expect(await financeFlagOn('finApprovalsRead', 't-2')).toBe(true);
  });

  it('without a tag reader (finance has none) the all-on list is ignored (#2394)', async () => {
    setAllOnTagReader(undefined);
    withFlags({ 'acadAllOn@tenants': 't-1' });
    expect(await financeFlagOn('finApprovalsRead', 't-1')).toBe(false);
  });

  it('with a tag reader, a listed internal-* tenant reads every switch on; its own tenant key still wins (#2394)', async () => {
    setAllOnTagReader(async (id) => (id === 't-1' ? 'internal-dev' : 'production'));
    withFlags({ 'acadAllOn@tenants': 't-0,t-1,t-2' });
    expect(await financeFlagOn('finApprovalsRead', 't-1')).toBe(true);
    expect(await financeFlagOn('finCheques', 't-1')).toBe(true);
    expect(await financeFlagOn('finApprovalsRead', 't-2')).toBe(false);
    expect(await financeFlagOn('finApprovalsRead', '')).toBe(false);
    withFlags({ 'acadAllOn@tenants': 't-1', 'finCheques@tenant:t-1': 'off' });
    expect(await financeFlagOn('finCheques', 't-1')).toBe(false);
    setAllOnTagReader(undefined);
  });

  it('the guard answers 404 FEATURE_DISABLED while off, and without a verified tenant', async () => {
    const Guard = FinanceFlagGuard('finApprovalsRead');
    withFlags({ 'finApprovalsRead@tenant:t-1': 'on' });
    await expect(new Guard().canActivate(http({ tenantId: 't-1' })) as Promise<boolean>).resolves.toBe(true);
    for (const user of [{ tenantId: 't-2' }, {}, undefined]) {
      const err = await Promise.resolve(new Guard().canActivate(http(user)) as Promise<boolean>).catch((e) => e);
      expect(err).toBeInstanceOf(NotFoundException);
      expect((err as NotFoundException).getResponse()).toMatchObject({ code: 'FEATURE_DISABLED' });
    }
  });
});
