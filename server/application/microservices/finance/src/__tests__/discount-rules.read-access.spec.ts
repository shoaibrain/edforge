import { routesOf } from '../../../../test/finance-access-harness';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { DiscountRulesController } from '../discount-rules/discount-rules.controller';

describe('discount rules are school policy: reads are finance-staff only (#1823)', () => {
  const reads = routesOf(DiscountRulesController).filter((r) => r.method === 'GET');

  it('covers list and get', () => {
    expect(reads).toHaveLength(2);
  });

  it.each(reads.map((r) => [`${r.name} (GET ${r.path})`, r] as const))('%s runs PermissionGuard then FinanceStaffGuard', (_l, r) => {
    expect(r.guards).toEqual([PermissionGuard, FinanceStaffGuard]);
  });
});
