import { NotFoundException } from '@nestjs/common';
import { SchoolSearchSwitchGuard, schoolSearchOn } from './school-search-switch';

const TENANT_A = '11111111-aaaa-4aaa-8aaa-111111111111';
const TENANT_B = '22222222-bbbb-4bbb-8bbb-222222222222';
const http = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as never;
const setFlags = (byService: Record<string, Record<string, string>>) => { process.env.CORE_FLAGS_JSON = JSON.stringify(byService); };

describe('the school search switch (#2401)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it.each(['identity', 'academics'] as const)('%s: off when unset, off or warn; on for on and enforce', async (service) => {
    setFlags({});
    await expect(schoolSearchOn(service, TENANT_A)).resolves.toBe(false);
    for (const [value, on] of [['off', false], ['warn', false], ['yes', false], ['on', true], ['enforce', true]] as const) {
      setFlags({ [service]: { acadSchoolSearch: value } });
      await expect(schoolSearchOn(service, TENANT_A)).resolves.toBe(on);
    }
  });

  it('a tenant key wins over the global key, both ways', async () => {
    setFlags({ identity: { acadSchoolSearch: 'off', [`acadSchoolSearch@tenant:${TENANT_A}`]: 'on' } });
    await expect(schoolSearchOn('identity', TENANT_A)).resolves.toBe(true);
    await expect(schoolSearchOn('identity', TENANT_B)).resolves.toBe(false);
    setFlags({ identity: { acadSchoolSearch: 'on', [`acadSchoolSearch@tenant:${TENANT_A}`]: 'off' } });
    await expect(schoolSearchOn('identity', TENANT_A)).resolves.toBe(false);
    await expect(schoolSearchOn('identity', TENANT_B)).resolves.toBe(true);
  });

  it("each service reads its own parameter only", async () => {
    setFlags({ academics: { acadSchoolSearch: 'on' } });
    await expect(schoolSearchOn('identity', TENANT_A)).resolves.toBe(false);
    await expect(schoolSearchOn('academics', TENANT_A)).resolves.toBe(true);
  });

  it('the guard answers 404 FEATURE_DISABLED while off, and without a verified tenant', async () => {
    const Guard = SchoolSearchSwitchGuard('academics');
    setFlags({ academics: { [`acadSchoolSearch@tenant:${TENANT_A}`]: 'on' } });
    await expect(new Guard().canActivate(http({ tenantId: TENANT_A })) as Promise<boolean>).resolves.toBe(true);
    for (const user of [{ tenantId: TENANT_B }, {}, undefined]) {
      const err = await (new Guard().canActivate(http(user)) as Promise<boolean>).catch((e) => e);
      expect(err).toBeInstanceOf(NotFoundException);
      expect((err as NotFoundException).getResponse()).toMatchObject({ code: 'FEATURE_DISABLED', meta: { flag: 'acadSchoolSearch' } });
    }
  });
});
