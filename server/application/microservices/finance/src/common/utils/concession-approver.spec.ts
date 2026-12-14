import { ForbiddenException } from '@nestjs/common';
import { assertConcessionApprover } from './concession-approver';
import { FinanceErrors } from '../errors/finance-errors';

const ctx = (role: string) => ({ userId: 'u1', tenantId: 't1', role }) as never;

describe('assertConcessionApprover', () => {
  const identity = (roles: string[]) => ({ getSchoolRoles: jest.fn().mockResolvedValue(roles) });

  it('lets a TenantAdmin activate an agreement without a role lookup', async () => {
    const id = identity([]);
    await expect(assertConcessionApprover(id, 's1', ctx('TenantAdmin'), 'agreement_activate')).resolves.toBeUndefined();
    expect(id.getSchoolRoles).not.toHaveBeenCalled();
  });

  it('lets a school Principal activate and re-version an agreement', async () => {
    await expect(
      assertConcessionApprover(identity(['Principal']), 's1', ctx('SchoolStaff'), 'agreement_activate'),
    ).resolves.toBeUndefined();
  });

  it('refuses other staff with APPROVER_REQUIRED', async () => {
    await expect(
      assertConcessionApprover(identity(['Accountant']), 's1', ctx('SchoolStaff'), 'agreement_activate'),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.APPROVER_REQUIRED } });
    await expect(
      assertConcessionApprover(identity([]), 's1', ctx('SchoolStaff'), 'agreement_activate'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
