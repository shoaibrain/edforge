import { ForbiddenException } from '@nestjs/common';
import { financeFlagOn } from '../common/flags/finance-flags';
import { FinanceSwitchesService, EXPOSED_FINANCE_SWITCHES } from './finance-switches.service';
import type { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';

// finRemindSend counts as a finance flag here and finDeliveryStatus does not,
// whichever switch pull requests have merged, so both branches are pinned.
jest.mock('../common/flags/finance-flags', () => ({
  FINANCE_FLAGS: ['finApprovalsRead', 'finCheques', 'finHostelProration', 'finRemindSend'],
  financeFlagOn: jest.fn(),
}));
const flagOn = financeFlagOn as unknown as jest.Mock<Promise<boolean>, [string, string]>;

const ctx = (role: string): RequestContext => ({ userId: 'u-1', tenantId: 't-1', email: '', role, jwtToken: 'tok' } as RequestContext);

function build(roles: string[] | Error = []) {
  const getSchoolRoles = jest.fn(async () => {
    if (roles instanceof Error) throw roles;
    return roles;
  });
  const service = new FinanceSwitchesService({ getSchoolRoles } as unknown as IdentityClientService);
  return { service, getSchoolRoles };
}

describe('FinanceSwitchesService.switchesFor', () => {
  beforeEach(() => flagOn.mockReset());

  it('answers every exposed switch and nothing else, read for the given tenant', async () => {
    flagOn.mockResolvedValue(false);
    const { service } = build();
    const { switches } = await service.switchesFor('t-1');
    expect(Object.keys(switches).sort()).toEqual([...EXPOSED_FINANCE_SWITCHES].sort());
    expect(Object.values(switches).every((v) => v === false)).toBe(true);
    for (const [, tenant] of flagOn.mock.calls) expect(tenant).toBe('t-1');
    expect(flagOn.mock.calls.map(([k]) => k)).not.toContain('finCheques');
  });

  it('reports a switch on only where the flag read says on', async () => {
    flagOn.mockImplementation(async (key) => key === 'finRemindSend');
    const { service } = build();
    const { switches } = await service.switchesFor('t-1');
    expect(switches).toEqual({ finRemindSend: true, finDeliveryStatus: false, finCounterMethods: false, finCounterCard: false, finVaryingFees: false });
    expect(flagOn).toHaveBeenCalledWith('finRemindSend', 't-1');
  });

  it('a listed switch that is not a finance flag reads false without a flag read', async () => {
    flagOn.mockResolvedValue(true);
    const { service } = build();
    const { switches } = await service.switchesFor('t-1');
    expect(switches.finDeliveryStatus).toBe(false);
    expect(flagOn.mock.calls.map(([k]) => k)).toEqual(['finRemindSend']);
  });
});

describe('FinanceSwitchesService.assertStaffReader', () => {
  it('lets a tenant admin read without a school', async () => {
    const { service, getSchoolRoles } = build();
    await expect(service.assertStaffReader(undefined, ctx('TenantAdmin'))).resolves.toBeUndefined();
    expect(getSchoolRoles).not.toHaveBeenCalled();
  });

  it.each([['Teacher'], ['Accountant'], ['Principal'], ['Staff']])('lets a %s at the school read', async (role) => {
    const { service, getSchoolRoles } = build([role]);
    await expect(service.assertStaffReader('s-1', ctx('TenantUser'))).resolves.toBeUndefined();
    expect(getSchoolRoles).toHaveBeenCalledWith('u-1', 's-1', expect.objectContaining({ tenantId: 't-1' }));
  });

  it('lets a teacher who is also a parent read (a staff role is held)', async () => {
    const { service } = build(['Teacher', 'Parent']);
    await expect(service.assertStaffReader('s-1', ctx('TenantUser'))).resolves.toBeUndefined();
  });

  it.each([[['Parent']], [['Student']], [['Parent', 'Student']], [[]]])('refuses roles %j with 403', async (roles) => {
    const { service } = build(roles);
    await expect(service.assertStaffReader('s-1', ctx('TenantUser'))).rejects.toMatchObject({
      status: 403,
      response: { code: 'SWITCHES_STAFF_ONLY' },
    });
  });

  it.each([[undefined], ['']])('refuses a non-admin with no school (%j) without asking identity', async (schoolId) => {
    const { service, getSchoolRoles } = build(['Teacher']);
    await expect(service.assertStaffReader(schoolId, ctx('TenantUser'))).rejects.toBeInstanceOf(ForbiddenException);
    expect(getSchoolRoles).not.toHaveBeenCalled();
  });

  it('fails closed when the role check fails', async () => {
    const { service } = build(new Error('identity down'));
    await expect(service.assertStaffReader('s-1', ctx('TenantUser'))).rejects.toThrow('identity down');
  });
});
