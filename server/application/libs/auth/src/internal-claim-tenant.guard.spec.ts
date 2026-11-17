/**
 * CORE-3.B10 (XM-06): internal routes take the tenant from the verified JWT
 * under flag `internalClaimTenant`. The passport verification is stubbed;
 * the decision and the header/body rewrite are what is under test.
 */
import { ForbiddenException } from '@nestjs/common';
import { InternalClaimTenantGuard } from './internal-claim-tenant.guard';

const Guard = InternalClaimTenantGuard('finance');
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { internalClaimTenant: mode } });
};

function run(opts: { tokenTenant?: string; headerTenant?: string; bodyTenant?: string }) {
  const req: Record<string, any> = {
    method: 'POST',
    path: '/internal/webhooks/enrollment-completed',
    headers: opts.headerTenant ? { 'x-tenant-id': opts.headerTenant } : {},
    body: opts.bodyTenant ? { tenantId: opts.bodyTenant } : {},
  };
  const guard = new Guard() as unknown as { jwt: { canActivate(): Promise<boolean> }; canActivate(ctx: unknown): Promise<boolean> };
  guard.jwt = {
    canActivate: async () => {
      if (!opts.tokenTenant) throw new Error('Unauthorized');
      req.user = { tenantId: opts.tokenTenant };
      return true;
    },
  };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) };
  return { result: guard.canActivate(ctx), req };
}

let lines: string[];
let write: jest.SpyInstance;
beforeEach(() => {
  lines = [];
  write = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => {
    lines.push(String(l));
    return true;
  }) as never);
});
afterEach(() => {
  write.mockRestore();
  withFlag(undefined);
});

describe('InternalClaimTenantGuard (CORE-3.B10)', () => {
  it.each([undefined, 'off'])('flag %s: passes without a token and leaves the stated tenant alone (today)', async (mode) => {
    withFlag(mode);
    const { result, req } = run({ headerTenant: 'tenant-b' });
    await expect(result).resolves.toBe(true);
    expect(req.headers['x-tenant-id']).toBe('tenant-b');
  });

  describe('enforce', () => {
    beforeEach(() => withFlag('enforce'));

    it('a header tenant that differs from the verified token tenant → 403 INTERNAL_TENANT_MISMATCH', async () => {
      await expect(run({ tokenTenant: 'tenant-a', headerTenant: 'tenant-b' }).result).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('a body tenant that differs from the token tenant → 403', async () => {
      await expect(run({ tokenTenant: 'tenant-a', bodyTenant: 'tenant-b' }).result).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'INTERNAL_TENANT_MISMATCH' }),
      });
    });

    it('no verified token → 403', async () => {
      await expect(run({ headerTenant: 'tenant-a' }).result).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('a matching or absent stated tenant passes, and the handler sees the token tenant', async () => {
      const a = run({ tokenTenant: 'tenant-a', headerTenant: 'tenant-a', bodyTenant: 'tenant-a' });
      await expect(a.result).resolves.toBe(true);
      expect(a.req.headers['x-tenant-id']).toBe('tenant-a');
      const b = run({ tokenTenant: 'tenant-a' });
      await expect(b.result).resolves.toBe(true);
      expect(b.req.headers['x-tenant-id']).toBe('tenant-a');
    });
  });

  it('warn: a mismatch passes and is recorded', async () => {
    withFlag('warn');
    await expect(run({ tokenTenant: 'tenant-a', headerTenant: 'tenant-b' }).result).resolves.toBe(true);
    expect(lines.some((l) => l.includes('"InternalTenantClaimRefusal":1') && l.includes('"Reason":"tenant-mismatch"') && l.includes('"Mode":"warn"'))).toBe(true);
  });
});
