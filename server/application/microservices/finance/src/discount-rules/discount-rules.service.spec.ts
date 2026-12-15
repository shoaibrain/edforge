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
    getTableName: () => 'edforge-finance-test',
    putItemWithAudit: jest.fn().mockResolvedValue(undefined),
    getItem: jest.fn().mockResolvedValue({ discountRuleId: 'r-1', schoolId: 'school-1', ...base, condition: { type: 'sibling', minSiblings: 2 }, version: 1 }),
    updateItemWithAudit: jest.fn(async () => ({ discountRuleId: 'r-1', schoolId: 'school-1', ...base, condition: { type: 'sibling', minSiblings: 2 }, isActive: true, createdAt: 'x', updatedAt: 'y' })),
  };
  const service = new DiscountRulesService(ddb as any, {} as any, { getStudentDirectoryBySchool: jest.fn(async () => new Map([['11111111-1111-4111-8111-111111111111', {}], ['22222222-2222-4222-8222-222222222222', {}]])) } as any);
  return { ddb, service };
}

describe('DiscountRulesService — only sibling rules are accepted (FIN-2.21)', () => {
  it('#1878: creates a scholarship rule that names its students', async () => {
    const { ddb, service } = harness();
    await service.create('school-1', { ...base, condition: { type: 'scholarship', studentIds: ['22222222-2222-4222-8222-222222222222'] } } as any, ctx);
    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
  });

  it('refuses a named-student rule that names someone who is not a student of the school', async () => {
    const { service } = harness();
    await expect(
      service.create('school-1', { ...base, condition: { type: 'staff_child', studentIds: ['33333333-3333-4333-8333-333333333333'] } } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'DISCOUNT_RULE_STUDENT_NOT_IN_SCHOOL', params: { count: 1 } } });
  });

  it('#1878: a staff-child rule with no students is refused', async () => {
    const { ddb, service } = harness();
    await expect(service.create('school-1', { ...base, condition: { type: 'staff_child', studentIds: [] } } as any, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'DISCOUNT_RULE_TYPE_NOT_SUPPORTED' }),
    });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('creates a sibling rule', async () => {
    const { ddb, service } = harness();
    await service.create('school-1', { ...base, condition: { type: 'sibling', minSiblings: 2 } } as any, ctx);
    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    const [, rule, audit] = ddb.putItemWithAudit.mock.calls[0] as any[];
    expect(audit.Put.Item).toMatchObject({ action: 'discount_rule.created', subjectType: 'DISCOUNT_RULE', subjectId: rule.discountRuleId });
  });

  it.each([
    [{ type: 'scholarship', scholarshipId: 's-1' }],
    [{ type: 'early_payment', daysBefore: 10 }],
    [{ type: 'manual' }],
  ])('refuses %j on create with 400 DISCOUNT_RULE_TYPE_NOT_SUPPORTED, storing nothing', async (condition) => {
    const { ddb, service } = harness();
    await expect(service.create('school-1', { ...base, condition } as any, ctx)).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ code: 'DISCOUNT_RULE_TYPE_NOT_SUPPORTED', params: { conditionType: condition.type } }),
    });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('refuses switching a rule to an unsupported condition, before any read or write', async () => {
    const { ddb, service } = harness();
    await expect(service.update('school-1', 'r-1', { condition: { type: 'staff_child' } } as any, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'DISCOUNT_RULE_TYPE_NOT_SUPPORTED' }),
    });
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('an update that leaves the condition alone is not checked', async () => {
    const { ddb, service } = harness();
    await service.update('school-1', 'r-1', { value: 15 } as any, ctx);
    expect(ddb.updateItemWithAudit).toHaveBeenCalledTimes(1);
    expect((ddb.updateItemWithAudit.mock.calls[0] as any[])[7].Put.Item).toMatchObject({
      action: 'discount_rule.updated',
      subjectId: 'r-1',
      before: { value: base.value },
      after: { value: 15 },
    });
  });

  it('a delete writes its audit row in the same transaction', async () => {
    const { ddb, service } = harness();
    await service.delete('school-1', 'r-1', ctx);
    expect((ddb.updateItemWithAudit.mock.calls[0] as any[])[7].Put.Item).toMatchObject({
      action: 'discount_rule.deleted',
      subjectId: 'r-1',
      after: { isActive: false },
    });
  });
});
