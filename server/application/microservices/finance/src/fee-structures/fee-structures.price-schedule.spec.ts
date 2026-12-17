/**
 * #1512 — a price change from a later date: the fee keeps billing at its price
 * until then, the change waits as a version row and a schedule entry, and
 * deleting that version cancels it.
 */
import { bsToGregorian } from '@aibrains/shared-types';
import { FeeStructuresService } from './fee-structures.service';
import { quartersOf } from '../common/services/pro-rate.service';
import { billDateOf, billedThrough, pendingPrice, scheduledPriceOn, withPriceOn } from './price-schedule';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

const FEE = {
  tenantId: 'tenant-1',
  entityKey: 'FEE_STRUCTURE#school-1#fs-1',
  entityType: 'FEE_STRUCTURE',
  feeStructureId: 'fs-1',
  schoolId: 'school-1',
  name: 'Monthly Tuition',
  academicYear: '2083-84',
  academicYearId: 'ay-1',
  feeType: 'tuition',
  amount: 4500,
  currency: 'NPR',
  taxRate: 0,
  taxType: 'none',
  frequency: 'monthly',
  gradeLevels: [],
  isActive: true,
  effectiveFrom: '2026-04-14',
  version: 3,
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z',
};
const YEARS = [{ yearId: 'ay-1', name: '2083-84', startDate: '2026-04-14', endDate: '2027-04-13' }];
const TERMS = [
  { termId: 't1', name: 'First Terminal', sequence: 1, startDate: '2026-04-14', endDate: '2026-08-31' },
  { termId: 't2', name: 'Second Terminal', sequence: 2, startDate: '2026-09-01', endDate: '2027-04-13' },
];
const PENDING = { feeStructureId: 'fs-2', effectiveFrom: '2027-01-15', amount: 5000, taxRate: 0, taxType: 'none' as const };

function harness(row: Record<string, unknown>, opts: { invoices?: unknown[]; owner?: Record<string, unknown> } = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-test',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === FEE.entityKey && opts.owner ? opts.owner : row)),
    updateItemWithAudit: jest.fn(),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [row] }),
    queryGSI: jest.fn(async (...args: unknown[]) =>
      args[3] === 'INVOICE#' ? { items: opts.invoices ?? [], hasMore: false } : { items: [row], hasMore: false }),
  };
  const events = { publishFeeStructureUpdated: jest.fn().mockResolvedValue(undefined), publishFeeStructureVersioned: jest.fn().mockResolvedValue(undefined) };
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getAcademicYears: jest.fn().mockResolvedValue(YEARS),
    getTermsForYear: jest.fn().mockResolvedValue(TERMS),
  };
  const service = new FeeStructuresService(ddb as any, events as any, identity as any);
  return { ddb, service, identity };
}

const invoice = (over: Record<string, unknown>) => ({
  invoiceId: 'inv-1', invoiceNumber: 'INV-0001', status: 'issued', academicYear: '2083-84',
  issuedDate: '2026-12-01', lineItems: [{ feeStructureId: 'fs-1' }], ...over,
});

beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] }));
afterEach(() => jest.useRealTimers());

describe('price schedule rules', () => {
  const fee = { amount: 4500, taxRate: 0, taxType: 'none' as const, priceSchedule: [PENDING, { ...PENDING, feeStructureId: 'fs-3', effectiveFrom: '2027-03-15', amount: 5500 }] };

  it('bills the price in force on the day', () => {
    expect(withPriceOn(fee, '2027-01-14').amount).toBe(4500);
    expect(withPriceOn(fee, '2027-01-15').amount).toBe(5000);
    expect(withPriceOn(fee, '2027-04-01').amount).toBe(5500);
    expect(scheduledPriceOn({}, '2030-01-01')).toBeUndefined();
    expect(pendingPrice(fee, '2027-02-01')?.feeStructureId).toBe('fs-3');
    expect(pendingPrice(fee, '2027-03-15')).toBeUndefined();
  });

  it('takes a bill\'s day from its period, its own date when it names none, and none from a label of no period', () => {
    const year = { startDate: '2026-04-14', endDate: '2027-04-13' };
    expect(billDateOf(undefined, '2026-12-17T10:00:00Z', year)).toBe('2026-12-17');
    expect(billDateOf('2083-10', '2026-12-17', year)).toBe(bsToGregorian(2083, 10, 1));
    expect(billDateOf('Q4', '2026-04-20', year)).toBe(quartersOf(year)[3].start);
    expect(billDateOf('Lab round', '2026-12-17', year)).toBeNull();
    expect(billDateOf('Q4', '2026-12-17', undefined)).toBeNull();
    expect(billedThrough('Q1', '2026-04-20', year)).toBe(quartersOf(year)[0].end);
  });

  it('reads a term label on the school\'s terms when they are given', () => {
    const terms = [
      { termId: 't1', name: 'First Terminal', sequence: 1, startDate: '2026-04-14', endDate: '2026-08-31' },
      { termId: 't2', name: 'Second Terminal', sequence: 2, startDate: '2026-09-01', endDate: '2027-04-13' },
    ];
    const year = { startDate: '2026-04-14', endDate: '2027-04-13', terms };
    expect(billDateOf('Second Terminal', '2026-05-01', year)).toBe('2026-09-01');
    expect(billDateOf('Term 2', '2026-05-01', year)).toBe('2026-09-01');
    expect(billDateOf('2083-10', '2026-12-17', year)).toBe('2026-09-01');
    expect(billedThrough('Second Terminal', '2026-05-01', year)).toBe('2027-04-13');
    expect(billedThrough('First Term', '2026-05-01', year)).toBe('2026-08-31');
  });
});

describe('FeeStructuresService.update — a new price from a later date', () => {
  it('keeps the fee and its price, writes a waiting version and a schedule entry in one transaction', async () => {
    const { ddb, service } = harness(FEE);
    const result = await service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15', reason: 'New fees from Magh' } as any, ctx);

    expect(result).toMatchObject({ id: 'fs-1', amount: 4500, isActive: true });
    expect(result.priceSchedule).toEqual([{ versionId: expect.any(String), effectiveFrom: '2027-01-15', amount: 5000, taxRate: 0, taxType: 'none' }]);
    const [, items] = ddb.transactWrite.mock.calls[0];
    expect(items[0].Put.Item).toMatchObject({
      amount: 5000, isActive: false, effectiveFrom: '2027-01-15', version: 4,
      versionParentId: 'fs-1', scheduledForFeeStructureId: 'fs-1', changeReason: 'New fees from Magh',
    });
    expect(items[0].Put.Item.priceSchedule).toBeUndefined();
    expect(items[1].Update.UpdateExpression).toContain('SET priceSchedule = :schedule');
    expect(items[1].Update.ExpressionAttributeValues[':entries']).toBe(0);
    expect(items[2].Put.Item).toMatchObject({ action: 'fee_structure.price_scheduled', after: { amount: 5000, effectiveFrom: '2027-01-15' } });
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('refuses a date inside or before a period already billed', async () => {
    const billed = [invoice({ billingPeriod: '2083-10' })];
    const { ddb, service } = harness(FEE, { invoices: billed });
    await expect(service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_CHANGE_BILLED', invoiceCount: 1 } });
    expect(ddb.transactWrite).not.toHaveBeenCalled();

    // A cancelled bill, or one for an earlier month, does not block it.
    const fine = harness(FEE, { invoices: [invoice({ billingPeriod: '2083-10', status: 'cancelled' }), invoice({ billingPeriod: '2083-08' })] });
    await expect(fine.service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx)).resolves.toBeDefined();
  });

  it('takes the change back out when a bill for a later period slipped in between the check and the write', async () => {
    const { ddb, service } = harness(FEE);
    const slipped = [invoice({ billingPeriod: '2083-10' })];
    let invoiceReads = 0;
    const original = ddb.queryGSI.getMockImplementation()!;
    ddb.queryGSI.mockImplementation(async (...args: unknown[]) => {
      if (args[3] === 'INVOICE#') return { items: invoiceReads++ === 0 ? [] : slipped, hasMore: false };
      return original(...args);
    });

    await expect(service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_CHANGE_BILLED', invoiceCount: 1 } });

    expect(ddb.transactWrite).toHaveBeenCalledTimes(2);
    const scheduledId = ddb.transactWrite.mock.calls[0][1][0].Put.Item.entityKey;
    const [, undo] = ddb.transactWrite.mock.calls[1];
    expect(undo[0].Update).toMatchObject({ Key: { entityKey: scheduledId } });
    expect(undo[0].Update.UpdateExpression).toContain('isActive = :inactive');
    expect(undo[undo.length - 1].Put.Item).toMatchObject({ action: 'fee_structure.price_change_cancelled' });
  });

  it('reads a termly fee\'s bills on the school\'s terms: a term billed through April blocks a change from January', async () => {
    const termly = { ...FEE, frequency: 'term' };
    const billed = [invoice({ billingPeriod: 'Second Terminal', issuedDate: '2026-09-05' })];
    const { ddb, service, identity } = harness(termly, { invoices: billed });
    await expect(service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_CHANGE_BILLED', invoiceCount: 1 } });
    expect(identity.getTermsForYear).toHaveBeenCalledWith('school-1', 'ay-1', ctx);
    expect(ddb.transactWrite).not.toHaveBeenCalled();

    const first = harness(termly, { invoices: [invoice({ billingPeriod: 'First Terminal', issuedDate: '2026-04-20' })] });
    await expect(first.service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx)).resolves.toBeDefined();

    const down = harness(termly, { invoices: billed });
    down.identity.getTermsForYear.mockResolvedValue(null);
    await expect(down.service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'IDENTITY_UNAVAILABLE' } });
    expect(down.ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a fee that is not termly never reads the terms', async () => {
    const { service, identity } = harness(FEE, { invoices: [invoice({ billingPeriod: '2083-08' })] });
    await service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx);
    expect(identity.getTermsForYear).not.toHaveBeenCalled();
  });

  it('refuses a second waiting change, other fields with it, and a date after the fee ends', async () => {
    const waiting = harness({ ...FEE, priceSchedule: [PENDING] });
    await expect(waiting.service.update('school-1', 'fs-1', { amount: 5200, effectiveFrom: '2027-02-01' } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_CHANGE_PENDING', pendingFeeStructureId: 'fs-2' } });
    // A change at once is refused too while one waits.
    await expect(waiting.service.update('school-1', 'fs-1', { amount: 5200 } as any, ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_CHANGE_PENDING' } });

    const { service } = harness(FEE);
    await expect(service.update('school-1', 'fs-1', { amount: 5000, name: 'Tuition', effectiveFrom: '2027-01-15' } as any, ctx))
      .rejects.toThrow('change name on its own');
    const ending = harness({ ...FEE, effectiveTo: '2027-01-01' });
    await expect(ending.service.update('school-1', 'fs-1', { amount: 5000, effectiveFrom: '2027-01-15' } as any, ctx))
      .rejects.toThrow('The fee ends on 2027-01-01');
  });

  it('a change at once after a scheduled price took effect starts from that price and leaves the schedule behind', async () => {
    const { ddb, service } = harness({ ...FEE, priceSchedule: [{ ...PENDING, effectiveFrom: '2026-12-01', taxRate: 13, taxType: 'vat' }] });
    const result = await service.update('school-1', 'fs-1', { amount: 5200, reason: 'Correction' } as any, ctx);

    expect(result).toMatchObject({ amount: 5200, taxRate: 13, taxType: 'vat', isActive: true });
    const created = ddb.transactWrite.mock.calls[0][1][0].Put.Item;
    expect(created.priceSchedule).toBeUndefined();
    expect(created.changeReason).toBe('Correction');
  });
});

describe('FeeStructuresService.delete — cancelling a waiting price', () => {
  const VERSION = { ...FEE, entityKey: 'FEE_STRUCTURE#school-1#fs-2', feeStructureId: 'fs-2', amount: 5000, isActive: false, version: 4, scheduledForFeeStructureId: 'fs-1' };

  it('retires the version and takes its entry off the fee in one transaction', async () => {
    const { ddb, service } = harness(VERSION, { owner: { ...FEE, priceSchedule: [PENDING] } });
    await service.delete('school-1', 'fs-2', ctx);

    const [, items] = ddb.transactWrite.mock.calls[0];
    expect(items[0].Update.Key.entityKey).toBe('FEE_STRUCTURE#school-1#fs-2');
    expect(items[1].Update).toMatchObject({ UpdateExpression: expect.stringContaining('REMOVE priceSchedule'), Key: { entityKey: FEE.entityKey } });
    expect(items[2].Put.Item).toMatchObject({ action: 'fee_structure.price_change_cancelled', subjectId: 'fs-1' });
  });

  it('refuses once the price is in force', async () => {
    const { ddb, service } = harness(VERSION, { owner: { ...FEE, priceSchedule: [{ ...PENDING, effectiveFrom: '2026-12-01' }] } });
    await expect(service.delete('school-1', 'fs-2', ctx)).rejects.toMatchObject({ response: { code: 'FEE_STRUCTURE_NOT_CURRENT' } });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});
