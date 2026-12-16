import { FeeStructuresService } from './fee-structures.service';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

const years = [
  { yearId: 'y-26', name: '2026', startDate: '2026-04-14' },
  { yearId: 'y-27', name: '2027', startDate: '2027-04-14' },
];

function sourceFee(id: string, name: string) {
  return { feeStructureId: id, name, feeType: 'tuition', amount: 1000, currency: 'NPR', frequency: 'monthly', isActive: true };
}

function harness() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-test',
    putItemWithAudit: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, _sk: string, _op: string, _f: string, values: Record<string, unknown>) => ({
      items: values[':academicYear'] === '2026' ? [sourceFee('fs-1', 'Tuition'), sourceFee('fs-2', 'Lab')] : [sourceFee('fs-9', 'Lab')],
      hasMore: false,
    })),
  };
  const identity = { getAcademicYears: jest.fn().mockResolvedValue(years) };
  const service = new FeeStructuresService(ddb as any, {} as any, identity as any);
  return { ddb, service };
}

const dto = { fromAcademicYearId: 'y-26', toAcademicYearId: 'y-27' };

describe('FeeStructuresService.copyYear dryRun', () => {
  it('writes nothing but returns the same plan as a real run', async () => {
    const dry = harness();
    const real = harness();
    const dryResult = await dry.service.copyYear('school-1', { ...dto, dryRun: true }, ctx);
    const realResult = await real.service.copyYear('school-1', dto, ctx);

    expect(dry.ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(real.ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    expect(dryResult.items.map((i) => i.name)).toEqual(realResult.items.map((i) => i.name));
    expect(dryResult.items).toHaveLength(1);
    expect(dryResult.skipped).toEqual([{ feeStructureId: 'fs-2', reason: 'ALREADY_IN_TARGET_YEAR' }]);
  });
});
