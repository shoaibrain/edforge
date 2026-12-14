/**
 * Fee structures are always soft-deleted (FIN-2.9, F-10.3): a hard-deleted
 * fee vanished from the fee-family guard, so re-creating it billed a period
 * that was already billed.
 */
import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { FeeStructuresService } from './fee-structures.service';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function harness(row: Record<string, unknown> | null) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-test',
    getItem: jest.fn().mockResolvedValue(row),
    updateItemWithAudit: jest.fn().mockResolvedValue({}),
    deleteItem: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const service = new FeeStructuresService(ddb as any, {} as any, {} as any);
  return { ddb, service };
}

describe('FeeStructuresService.delete — always a soft delete', () => {
  it.each([
    ['a v1 fee', { feeStructureId: 'fs-1', version: 1 }],
    ['a versioned fee', { feeStructureId: 'fs-1', version: 3, versionParentId: 'fs-0' }],
  ])('%s stays stored, inactive and marked deleted', async (_label, row) => {
    const { ddb, service } = harness(row);
    await service.delete('school-1', 'fs-1', ctx);

    expect(ddb.deleteItem).not.toHaveBeenCalled();
    const [, , key, expression, values, condition] = ddb.updateItemWithAudit.mock.calls[0];
    expect(key).toBe('FEE_STRUCTURE#school-1#fs-1');
    expect(expression).toContain('isActive = :inactive');
    expect(expression).toContain('deletedAt = :now');
    expect(values).toMatchObject({ ':inactive': false, ':userId': 'op-1' });
    expect(condition).toBe('attribute_exists(entityKey)');
    expect(ddb.updateItemWithAudit.mock.calls[0][7].Put.Item).toMatchObject({
      action: 'fee_structure.deleted',
      subjectType: 'FEE_STRUCTURE',
      subjectId: 'fs-1',
      after: { isActive: false },
    });
  });

  it('an unknown fee is 404 and nothing is written', async () => {
    const { ddb, service } = harness(null);
    await expect(service.delete('school-1', 'fs-x', ctx)).rejects.toThrow(NotFoundException);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('the fee list leaves deleted fees out', async () => {
    const { ddb, service } = harness(null);
    await service.list('school-1', ctx, { isActive: false });
    const filter = ddb.queryGSI.mock.calls[0][5] as string;
    expect(filter).toContain('attribute_not_exists(deletedAt)');
    expect(filter).toContain('isActive = :isActive');
  });

  it('deleting a deleted fee is a no-op that keeps the first deletedAt', async () => {
    const { service, ddb } = harness({ feeStructureId: 'fs-1', version: 1, isActive: false, deletedAt: '2026-08-01T00:00:00.000Z' });
    await service.delete('school-1', 'fs-1', ctx);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('a deleted fee cannot be updated', async () => {
    const { service, ddb } = harness({ feeStructureId: 'fs-1', version: 1, isActive: false, deletedAt: '2026-08-01T00:00:00.000Z' });
    await expect(service.update('school-1', 'fs-1', { name: 'Renamed' } as any, ctx)).rejects.toThrow('has been deleted');
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });
});

describe('FeeStructuresService.delete — refused once billed (#1514)', () => {
  const fee = { feeStructureId: 'fs-2', version: 2, versionParentId: 'fs-1', academicYear: '2083', isActive: true };
  const feeRow = (id: string, extra: Record<string, unknown> = {}) => ({
    entityType: 'FEE_STRUCTURE', schoolId: 'school-1', academicYear: '2083', name: 'Tuition', feeType: 'tuition',
    frequency: 'monthly', gradeLevels: ['4'], isActive: true, version: 1, feeStructureId: id, ...extra,
  });
  const invoice = (status: string, feeId: string) => ({ entityType: 'INVOICE', status, studentId: 's1', lineItems: [{ feeStructureId: feeId, total: 100 }] });

  function billedHarness(invoices: unknown[], truncated = false) {
    const h = harness(fee);
    (h.ddb as any).query = jest.fn().mockResolvedValue({ items: [feeRow('fs-1'), feeRow('fs-2', { version: 2, versionParentId: 'fs-1' })] });
    h.ddb.queryGSI.mockImplementation(async (...args: unknown[]) =>
      args[3] === 'INVOICE#'
        ? { items: invoices, hasMore: truncated, lastEvaluatedKey: truncated ? Buffer.from('{"a":1}').toString('base64') : undefined }
        : { items: [feeRow('fs-1'), feeRow('fs-2', { version: 2, versionParentId: 'fs-1' })], hasMore: false });
    (h.service as any).usageLimits = { pageSize: 500, maxInvoices: 10_000, maxPages: 1, timeBudgetMs: 15_000 };
    return h;
  }

  it.each(['issued', 'paid', 'draft', 'cancelled'])('409 FEE_STRUCTURE_BILLED when a %s invoice line names an earlier version of the fee', async (status) => {
    const { ddb, service } = billedHarness([invoice(status, 'fs-1')]);
    const err = await service.delete('school-1', 'fs-2', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'FEE_STRUCTURE_BILLED', invoiceCount: 1 });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('deletes a fee that only other fees were billed from', async () => {
    const { ddb, service } = billedHarness([invoice('issued', 'fs-other')]);
    await service.delete('school-1', 'fs-2', ctx);
    expect(ddb.updateItemWithAudit).toHaveBeenCalledTimes(1);
  });

  it('refuses with 503 when the billing history could not be read to the end', async () => {
    const { ddb, service } = billedHarness([invoice('issued', 'fs-other')], true);
    await expect(service.delete('school-1', 'fs-2', ctx)).rejects.toThrow(ServiceUnavailableException);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });
});
