import { summarizeFeeUsage, type UsageInvoice } from './fee-usage';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';

function fee(id: string, overrides: Partial<FeeStructureEntity> = {}): FeeStructureEntity {
  return {
    feeStructureId: id,
    schoolId: 'school-1',
    academicYear: '2083',
    name: 'Tuition',
    feeType: 'tuition',
    amount: 1000,
    currency: 'NPR',
    taxRate: 0,
    taxType: 'none',
    frequency: 'monthly',
    gradeLevels: ['4'],
    isActive: true,
    effectiveFrom: '2026-04-14',
    version: 1,
    createdAt: '2026-04-01T00:00:00Z',
    ...overrides,
  } as FeeStructureEntity;
}

function invoice(status: string, studentId: string, lines: Array<[string, number]>, paid = 0): UsageInvoice {
  const grandTotal = lines.reduce((s, [, t]) => s + t, 0);
  return {
    status: status as UsageInvoice['status'],
    studentId,
    grandTotal,
    amountPaid: paid,
    lineItems: lines.map(([feeStructureId, total]) => ({ feeStructureId, total })),
  };
}

describe('summarizeFeeUsage', () => {
  const catalog = [
    fee('tuition-v1', { isActive: false }),
    fee('tuition-v2', { versionParentId: 'tuition-v1', version: 2, amount: 1200 }),
    fee('bus', { name: 'Bus', feeType: 'transport', amount: 500 }),
    fee('lab', { name: 'Lab', feeType: 'lab', amount: 300 }),
  ];

  it('one row per fee family, the versions together under the chain root', () => {
    const items = summarizeFeeUsage(catalog, []);
    expect(items.map((i) => [i.familyId, i.currentFeeStructureId, i.feeStructureIds])).toEqual([
      ['bus', 'bus', ['bus']],
      ['lab', 'lab', ['lab']],
      ['tuition-v1', 'tuition-v2', ['tuition-v1', 'tuition-v2']],
    ]);
    expect(items.every((i) => i.neverBilled && i.agreements === undefined)).toBe(true);
  });

  it('billed and paid over issued-and-later invoices; drafts apart; cancelled left out', () => {
    const items = summarizeFeeUsage(catalog, [
      invoice('paid', 'stu-1', [['tuition-v1', 1000], ['bus', 500]], 1500),
      invoice('partially_paid', 'stu-2', [['tuition-v2', 1200], ['bus', 500]], 850),
      invoice('issued', 'stu-1', [['tuition-v2', 1200]]),
      invoice('draft', 'stu-3', [['tuition-v1', 1000]]),
      invoice('draft', 'stu-4', [['tuition-v2', 1200], ['custom-line', 99]]),
      invoice('cancelled', 'stu-5', [['bus', 500]], 0),
    ]);
    const tuition = items.find((i) => i.familyId === 'tuition-v1')!;
    const bus = items.find((i) => i.familyId === 'bus')!;

    expect(tuition).toMatchObject({
      invoices: 3, students: 2, billed: 3400, paid: 1600, drafts: 2, draftTotal: 2200, draftsAtOldVersion: 1, neverBilled: false,
    });
    expect(bus).toMatchObject({ invoices: 2, students: 2, billed: 1000, paid: 750, drafts: 0, neverBilled: false });
    expect(items.find((i) => i.familyId === 'lab')).toMatchObject({ invoices: 0, drafts: 0, neverBilled: true });
  });

  it('paid is the invoice payment spread by line totals, rounded once', () => {
    const [only] = summarizeFeeUsage([fee('a')], [
      invoice('partially_paid', 'stu-1', [['a', 100], ['other', 200]], 100),
      invoice('partially_paid', 'stu-2', [['a', 100], ['other', 200]], 100),
    ]);
    expect(only.paid).toBe(66.67);
    expect(only.billed).toBe(200);
  });

  it('a fee with only drafts is not never-billed', () => {
    const [only] = summarizeFeeUsage([fee('a')], [invoice('draft', 'stu-1', [['a', 100]])]);
    expect(only).toMatchObject({ invoices: 0, drafts: 1, draftsAtOldVersion: 0, neverBilled: false });
  });

  it('agreements: the live agreements covering the fee type', () => {
    const items = summarizeFeeUsage(catalog, [], [
      { coveredFeeTypes: ['tuition', 'transport'] },
      { coveredFeeTypes: ['tuition'] },
    ]);
    expect(Object.fromEntries(items.map((i) => [i.familyId, i.agreements]))).toEqual({ 'tuition-v1': 2, bus: 1, lab: 0 });
  });

  it('a deleted fee and its replacement are one family, the live one current', () => {
    const [only] = summarizeFeeUsage(
      [fee('old', { isActive: false, deletedAt: '2026-04-10T00:00:00Z' }), fee('new', { amount: 1100 })],
      [invoice('draft', 'stu-1', [['old', 1000]])],
    );
    expect(only).toMatchObject({ familyId: 'new', currentFeeStructureId: 'new', feeStructureIds: ['new', 'old'], draftsAtOldVersion: 1 });
  });
});
