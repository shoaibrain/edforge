/**
 * Fee structure updates: only changed values count, a price change makes a
 * complete new version, and a fee that is not current can't be repriced or
 * brought back over the fee that replaced it.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { FeeStructuresService } from './fee-structures.service';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

const FEE = {
  tenantId: 'tenant-1',
  entityKey: 'FEE_STRUCTURE#school-1#fs-1',
  entityType: 'FEE_STRUCTURE',
  feeStructureId: 'fs-1',
  schoolId: 'school-1',
  name: 'Monthly Tuition',
  academicYear: '2083',
  academicYearId: 'ay-1',
  feeType: 'tuition',
  amount: 4500,
  currency: 'NPR',
  taxRate: 0,
  taxType: 'none',
  frequency: 'monthly',
  gradeLevels: ['1', '2'],
  enrollmentTypes: [],
  autoApplyOnEnrollment: true,
  isActive: true,
  effectiveFrom: '2026-04-14',
  version: 3,
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z',
};

function harness(
  row: Record<string, unknown> | null,
  opts: { chain?: unknown[]; chainPages?: Array<{ items: unknown[]; lastEvaluatedKey?: string }>; catalog?: unknown[]; transactError?: unknown } = {},
) {
  const query = jest.fn().mockResolvedValue({ items: opts.chain ?? [row] });
  for (const page of opts.chainPages ?? []) query.mockResolvedValueOnce(page);
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-test',
    getItem: jest.fn().mockResolvedValue(row),
    updateItemWithAudit: jest.fn().mockImplementation(async () => ({ ...row, version: (row?.version as number) + 1 })),
    transactWrite: opts.transactError
      ? jest.fn().mockRejectedValue(opts.transactError)
      : jest.fn().mockResolvedValue(undefined),
    query,
    queryGSI: jest.fn().mockResolvedValue({ items: opts.catalog ?? [], hasMore: false }),
  };
  const events = {
    publishFeeStructureUpdated: jest.fn().mockResolvedValue(undefined),
    publishFeeStructureVersioned: jest.fn().mockResolvedValue(undefined),
  };
  const service = new FeeStructuresService(ddb as any, events as any, {} as any);
  return { ddb, events, service };
}

const wholeForm = (over: Record<string, unknown> = {}) => ({
  name: FEE.name,
  amount: FEE.amount,
  taxRate: FEE.taxRate,
  taxType: FEE.taxType,
  frequency: FEE.frequency,
  gradeLevels: FEE.gradeLevels,
  effectiveFrom: FEE.effectiveFrom,
  ...over,
});

describe('FeeStructuresService.update — only changed values count', () => {
  it('a whole form that only renames the fee updates in place, no new version', async () => {
    const { ddb, service } = harness(FEE);
    await service.update('school-1', 'fs-1', wholeForm({ name: 'Tuition' }) as any, ctx);

    expect(ddb.transactWrite).not.toHaveBeenCalled();
    const [, , , expression, values] = ddb.updateItemWithAudit.mock.calls[0];
    expect(expression).toContain('#f_name = :f_name');
    expect(expression).not.toContain('#f_amount');
    expect(values[':f_name']).toBe('Tuition');
    expect(ddb.updateItemWithAudit.mock.calls[0][7].Put.Item).toMatchObject({
      action: 'fee_structure.updated',
      after: { name: 'Tuition' },
    });
  });

  it('a form with nothing changed writes nothing', async () => {
    const { ddb, service } = harness(FEE);
    const result = await service.update('school-1', 'fs-1', wholeForm() as any, ctx);

    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(result.id).toBe('fs-1');
  });

  it('clearing an end date that is already unset is not a change', async () => {
    const { ddb, service } = harness(FEE);
    await service.update('school-1', 'fs-1', { effectiveTo: null } as any, ctx);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('an object sent with its keys in another order is not a change', async () => {
    const { ddb, service } = harness({ ...FEE, dueDateRule: { dayOfMonth: 10, type: 'fixed_day_of_month' } });
    await service.update('school-1', 'fs-1', { dueDateRule: { type: 'fixed_day_of_month', dayOfMonth: 10 } } as any, ctx);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('an empty description on a fee with none is not a change', async () => {
    const { ddb, service } = harness(FEE);
    await service.update('school-1', 'fs-1', wholeForm({ description: '' }) as any, ctx);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('an empty description clears a set one', async () => {
    const { ddb, service } = harness({ ...FEE, description: 'Billed monthly' });
    await service.update('school-1', 'fs-1', { description: '' } as any, ctx);
    expect(ddb.updateItemWithAudit.mock.calls[0][4][':f_description']).toBe('');
  });

  it('clearing a set end date writes null', async () => {
    const { ddb, service } = harness({ ...FEE, effectiveTo: '2027-04-13' });
    await service.update('school-1', 'fs-1', { effectiveTo: null } as any, ctx);
    expect(ddb.updateItemWithAudit.mock.calls[0][4][':f_effectiveTo']).toBeNull();
  });
});

describe('FeeStructuresService.update — a price change makes a complete new version', () => {
  it('carries every field changed with the price into the new version, and the audit matches', async () => {
    const { ddb, events, service } = harness(FEE);
    const dueDateRule = { type: 'fixed_day_of_month', dayOfMonth: 10 };
    const result = await service.update('school-1', 'fs-1', {
      amount: 5000,
      frequency: 'quarterly',
      dueDateRule,
      enrollmentTypes: ['new_admission'],
      reason: 'Board approved',
    } as any, ctx);

    const [, items] = ddb.transactWrite.mock.calls[0];
    expect(items[0].Put.Item).toMatchObject({
      amount: 5000,
      frequency: 'quarterly',
      dueDateRule,
      enrollmentTypes: ['new_admission'],
      name: FEE.name,
      isActive: true,
      versionParentId: 'fs-1',
      version: 4,
    });
    expect(items[1].Update.ConditionExpression).toBe('#v = :currentVersion AND isActive = :true');
    expect(items[2].Put.Item).toMatchObject({
      action: 'fee_structure.versioned',
      reason: 'Board approved',
      after: { version: 4, amount: 5000, frequency: 'quarterly', dueDateRule, enrollmentTypes: ['new_admission'] },
    });
    expect(events.publishFeeStructureVersioned.mock.calls[0][5]).toEqual(
      ['amount', 'frequency', 'dueDateRule', 'enrollmentTypes'],
    );
    expect(result.amount).toBe(5000);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('a price change on a retired or replaced fee is 409 FEE_STRUCTURE_NOT_CURRENT, not a 500', async () => {
    const { ddb, service } = harness({ ...FEE, isActive: false });
    await expect(service.update('school-1', 'fs-1', { amount: 5000 } as any, ctx)).rejects.toMatchObject({
      response: { code: 'FEE_STRUCTURE_NOT_CURRENT' },
    });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a fee changed by someone else between read and write is 409 FEE_STRUCTURE_NOT_CURRENT', async () => {
    const cancelled = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    });
    const { service } = harness(FEE, { transactError: cancelled });
    await expect(service.update('school-1', 'fs-1', { amount: 5000 } as any, ctx)).rejects.toMatchObject({
      response: { code: 'FEE_STRUCTURE_NOT_CURRENT' },
    });
  });

  it('any other write failure is passed on unchanged', async () => {
    const boom = new Error('throttled');
    const { service } = harness(FEE, { transactError: boom });
    await expect(service.update('school-1', 'fs-1', { amount: 5000 } as any, ctx)).rejects.toBe(boom);
  });

  it('changing the price and retiring in one request is refused', async () => {
    const { ddb, service } = harness(FEE);
    await expect(service.update('school-1', 'fs-1', { amount: 5000, isActive: false } as any, ctx))
      .rejects.toThrow(BadRequestException);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});

describe('FeeStructuresService.update — making a fee active again', () => {
  const retired = { ...FEE, isActive: false };

  it('a retired fee with no newer version and no active copy is made active in place', async () => {
    const { ddb, service } = harness(retired, { chain: [retired] });
    await service.update('school-1', 'fs-1', { isActive: true } as any, ctx);
    expect(ddb.updateItemWithAudit.mock.calls[0][4][':f_isActive']).toBe(true);
  });

  it('a version replaced by a later price change cannot be made active', async () => {
    const newer = { ...FEE, feeStructureId: 'fs-2', versionParentId: 'fs-1', createdAt: '2026-06-01T00:00:00.000Z' };
    const { ddb, service } = harness(retired, { chain: [retired, newer] });
    await expect(service.update('school-1', 'fs-1', { isActive: true } as any, ctx)).rejects.toMatchObject({
      response: { code: 'FEE_STRUCTURE_NOT_CURRENT' },
    });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('reads every page of the chain: a newer version on a later page still blocks', async () => {
    const newer = { ...FEE, feeStructureId: 'fs-2', versionParentId: 'fs-1', createdAt: '2026-06-01T00:00:00.000Z' };
    const { ddb, service } = harness(retired, {
      chainPages: [{ items: [retired], lastEvaluatedKey: Buffer.from('{"k":1}').toString('base64') }, { items: [newer] }],
    });
    await expect(service.update('school-1', 'fs-1', { isActive: true } as any, ctx)).rejects.toMatchObject({
      response: { code: 'FEE_STRUCTURE_NOT_CURRENT' },
    });
    expect(ddb.query).toHaveBeenCalledTimes(2);
    expect(ddb.query.mock.calls[1][7]).toEqual({ k: 1 });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('a fee identical to an active one cannot be made active, and the 409 names the active one', async () => {
    const copy = { ...FEE, feeStructureId: 'fs-9', entityKey: 'FEE_STRUCTURE#school-1#fs-9' };
    const { ddb, service } = harness(retired, { chain: [retired], catalog: [copy] });
    const err = await service.update('school-1', 'fs-1', { isActive: true } as any, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'FEE_STRUCTURE_DUPLICATE', existingFeeStructureId: 'fs-9' });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('making active and changing the price in one request is refused', async () => {
    const { ddb, service } = harness(retired, { chain: [retired] });
    await expect(service.update('school-1', 'fs-1', { isActive: true, amount: 5000 } as any, ctx)).rejects.toMatchObject({
      response: { code: 'FEE_STRUCTURE_NOT_CURRENT' },
    });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});

describe('FeeStructuresService.update — an edit cannot turn an active fee into a copy', () => {
  it('a price change that matches another active fee is 409 FEE_STRUCTURE_DUPLICATE', async () => {
    const copy = { ...FEE, feeStructureId: 'fs-9', entityKey: 'FEE_STRUCTURE#school-1#fs-9', amount: 5000 };
    const { ddb, service } = harness(FEE, { catalog: [copy] });
    const err = await service.update('school-1', 'fs-1', { amount: 5000 } as any, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'FEE_STRUCTURE_DUPLICATE', existingFeeStructureId: 'fs-9' });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('an in-place edit that matches another active fee is 409 FEE_STRUCTURE_DUPLICATE', async () => {
    const copy = { ...FEE, feeStructureId: 'fs-9', entityKey: 'FEE_STRUCTURE#school-1#fs-9', frequency: 'quarterly' };
    const { ddb, service } = harness(FEE, { catalog: [copy] });
    const err = await service.update('school-1', 'fs-1', { frequency: 'quarterly' } as any, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'FEE_STRUCTURE_DUPLICATE', existingFeeStructureId: 'fs-9' });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('a change outside the identity fields does not read the catalog', async () => {
    const { ddb, service } = harness(FEE);
    await service.update('school-1', 'fs-1', { description: 'Billed monthly' } as any, ctx);
    expect(ddb.queryGSI).not.toHaveBeenCalled();
    expect(ddb.updateItemWithAudit).toHaveBeenCalled();
  });

  it('editing a retired fee is not checked against the active catalog', async () => {
    const copy = { ...FEE, feeStructureId: 'fs-9', entityKey: 'FEE_STRUCTURE#school-1#fs-9', frequency: 'quarterly' };
    const { ddb, service } = harness({ ...FEE, isActive: false }, { catalog: [copy] });
    await service.update('school-1', 'fs-1', { frequency: 'quarterly' } as any, ctx);
    expect(ddb.queryGSI).not.toHaveBeenCalled();
    expect(ddb.updateItemWithAudit).toHaveBeenCalled();
  });
});

describe('FeeStructuresService.getVersionHistory — deleted versions', () => {
  it('leaves deleted versions out', async () => {
    const deleted = { ...FEE, feeStructureId: 'fs-2', versionParentId: 'fs-1', version: 4, isActive: false, deletedAt: '2026-08-01T00:00:00.000Z' };
    const { service } = harness(FEE, { chain: [deleted, FEE] });
    const history = await service.getVersionHistory('school-1', 'fs-1', ctx);
    expect(history.map((v) => v.id)).toEqual(['fs-1']);
  });

  it('a deleted fee is 404', async () => {
    const { service } = harness({ ...FEE, isActive: false, deletedAt: '2026-08-01T00:00:00.000Z' });
    await expect(service.getVersionHistory('school-1', 'fs-1', ctx)).rejects.toThrow(NotFoundException);
  });
});

describe('FeeStructuresService.get — deleted fees', () => {
  it('a deleted fee is 404, not shown as retired', async () => {
    const { service } = harness({ ...FEE, isActive: false, deletedAt: '2026-08-01T00:00:00.000Z' });
    await expect(service.get('school-1', 'fs-1', ctx)).rejects.toThrow(NotFoundException);
  });
});

describe('a fee update that names the version the page read', () => {
  it.each([[{ description: 'mine' }], [{ amount: 5000 }]])('refuses %j saved from an old version, writing nothing', async (change) => {
    const { service, ddb } = harness(FEE);
    await expect(service.update('school-1', 'fs-1', { ...change, expectedVersion: 2 } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('saves on the version read, and never stores the field', async () => {
    const { service, ddb } = harness(FEE);
    await service.update('school-1', 'fs-1', { description: 'mine', expectedVersion: 3 } as any, ctx);
    expect(ddb.updateItemWithAudit.mock.calls[0][3]).not.toContain('expectedVersion');
  });
});

describe('a fee version a price change replaced', () => {
  it('refuses a save from a page that read it before, writing nothing', async () => {
    const { service, ddb } = harness({ ...FEE, isActive: false, replacedByFeeStructureId: 'fs-2' });
    await expect(service.update('school-1', 'fs-1', { description: 'mine', expectedVersion: 3 } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('marks the replaced row, and conditions a versioned save on the mark being absent', async () => {
    const changed = harness(FEE);
    await changed.service.update('school-1', 'fs-1', { amount: 5000, expectedVersion: 3 } as any, ctx);
    const retire = changed.ddb.transactWrite.mock.calls[0][1][1].Update;
    expect(retire.UpdateExpression).toContain('replacedByFeeStructureId = :newId');
    const renamed = harness(FEE);
    await renamed.service.update('school-1', 'fs-1', { description: 'mine', expectedVersion: 3 } as any, ctx);
    expect(renamed.ddb.updateItemWithAudit.mock.calls[0][5]).toBe('#v = :currentVersion AND attribute_not_exists(replacedByFeeStructureId)');
  });
});
