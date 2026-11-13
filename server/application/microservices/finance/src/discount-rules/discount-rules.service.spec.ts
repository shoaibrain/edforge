/**
 * FIN-2.21: invoice generation applies only `sibling` discount rules, so a
 * rule of any other condition type is refused instead of stored and never
 * applied.
 */
import { DiscountRulesService } from './discount-rules.service';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin', email: 'op@example.org' } as any;
const base = {
  academicYearId: '11111111-1111-4111-8111-111111111111',
  name: 'Rule',
  type: 'percentage' as const,
  value: 10,
  applicableFeeTypes: ['tuition'],
  priority: 0,
};

function harness() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    putItem: jest.fn().mockResolvedValue(undefined),
    getItem: jest.fn().mockResolvedValue({ discountRuleId: 'r-1', schoolId: 'school-1', ...base, condition: { type: 'sibling', minSiblings: 2 }, version: 1 }),
    updateItem: jest.fn(async () => ({ discountRuleId: 'r-1', schoolId: 'school-1', ...base, condition: { type: 'sibling', minSiblings: 2 }, isActive: true, createdAt: 'x', updatedAt: 'y' })),
  };
  const service = new DiscountRulesService(ddb as any, {} as any);
  return { ddb, service };
}

describe('DiscountRulesService — only sibling rules are accepted (FIN-2.21)', () => {
  it('creates a sibling rule', async () => {
    const { ddb, service } = harness();
    await service.create('school-1', { ...base, condition: { type: 'sibling', minSiblings: 2 } } as any, ctx);
    expect(ddb.putItem).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ type: 'scholarship', scholarshipId: 's-1' }],
    [{ type: 'staff_child' }],
    [{ type: 'early_payment', daysBefore: 10 }],
    [{ type: 'manual' }],
  ])('refuses %j on create with 400 DISCOUNT_RULE_TYPE_NOT_SUPPORTED, storing nothing', async (condition) => {
    const { ddb, service } = harness();
    await expect(service.create('school-1', { ...base, condition } as any, ctx)).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ code: 'DISCOUNT_RULE_TYPE_NOT_SUPPORTED', params: { conditionType: condition.type } }),
    });
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('refuses switching a rule to an unsupported condition, before any read or write', async () => {
    const { ddb, service } = harness();
    await expect(service.update('school-1', 'r-1', { condition: { type: 'staff_child' } } as any, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'DISCOUNT_RULE_TYPE_NOT_SUPPORTED' }),
    });
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('an update that leaves the condition alone is not checked', async () => {
    const { ddb, service } = harness();
    await service.update('school-1', 'r-1', { value: 15 } as any, ctx);
    expect(ddb.updateItem).toHaveBeenCalledTimes(1);
  });
});
