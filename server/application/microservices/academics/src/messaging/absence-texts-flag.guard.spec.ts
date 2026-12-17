import { NotFoundException, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AbsenceTextsFlagGuard } from './absence-texts-flag.guard';
import { GuardianMessagesController } from './guardian-messages.controller';

const TENANT = 'tenant-a';
const ctx = (user?: { tenantId?: string }) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;
const flags = (value: Record<string, string>) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: value });
};

describe('AbsenceTextsFlagGuard (#1628: routes not in the API spec stay hidden in the app)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });

  it('404s when the flag is off or unset', async () => {
    flags({});
    await expect(new AbsenceTextsFlagGuard().canActivate(ctx({ tenantId: TENANT }))).rejects.toBeInstanceOf(NotFoundException);
    flags({ acadAbsenceTexts: 'off' });
    await expect(new AbsenceTextsFlagGuard().canActivate(ctx({ tenantId: TENANT }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('404s at warn: only the full behaviour shows the routes', async () => {
    flags({ acadAbsenceTexts: 'warn' });
    await expect(new AbsenceTextsFlagGuard().canActivate(ctx({ tenantId: TENANT }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('404s without a verified tenant', async () => {
    flags({ acadAbsenceTexts: 'on' });
    await expect(new AbsenceTextsFlagGuard().canActivate(ctx())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lets the request through when the flag is on for the tenant', async () => {
    flags({ [`acadAbsenceTexts@tenant:${TENANT}`]: 'on' });
    await expect(new AbsenceTextsFlagGuard().canActivate(ctx({ tenantId: TENANT }))).resolves.toBe(true);
    await expect(new AbsenceTextsFlagGuard().canActivate(ctx({ tenantId: 'tenant-b' }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('is applied to every route of the controller', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, GuardianMessagesController) as unknown[];
    expect(guards).toContain(AbsenceTextsFlagGuard);
  });
});
