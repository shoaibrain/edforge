import { feeCleanupReport, findPossibleDuplicates, type DuplicateInvoice } from './fee-reports';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';

function fee(id: string, o: Partial<FeeStructureEntity> = {}): FeeStructureEntity {
  return {
    feeStructureId: id, schoolId: 's', academicYear: '2083', name: 'Tuition', feeType: 'tuition', amount: 1000,
    currency: 'NPR', taxRate: 0, taxType: 'none', frequency: 'monthly', gradeLevels: ['4'], isActive: true,
    effectiveFrom: '2026-04-14', version: 1, ...o,
  } as FeeStructureEntity;
}
function inv(id: string, studentId: string, period: string | undefined, lines: Array<[string, number]>, status = 'issued'): DuplicateInvoice {
  return {
    invoiceId: id, invoiceNumber: `N-${id}`, status: status as DuplicateInvoice['status'], studentId, studentName: studentId,
    billingPeriod: period, lineItems: lines.map(([feeStructureId, total]) => ({ feeStructureId, total })),
  } as DuplicateInvoice;
}

describe('findPossibleDuplicates', () => {
  const catalog = [
    fee('t1'), fee('t2', { name: 'tuition ', effectiveFrom: '2026-04-14' }),
    fee('stat-a', { name: 'Stationery', feeType: 'miscellaneous', frequency: 'annual' }),
    fee('stat-b', { name: 'Stationery', feeType: 'miscellaneous', frequency: 'annual' }),
  ];

  it('flags the same period billed under two copies of one fee', () => {
    const out = findPossibleDuplicates(catalog, [inv('i1', 'a', 'Mangsir 2083', [['t1', 1000]]), inv('i2', 'a', 'mangsir  2083', [['t2', 1000]])]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ reason: 'same_period', invoiceIds: ['i1', 'i2'], amount: 2000 });
  });

  it('does not flag different periods or different children', () => {
    const out = findPossibleDuplicates(catalog, [
      inv('i1', 'a', 'Mangsir', [['t1', 1000]]), inv('i2', 'a', 'Poush', [['t1', 1000]]), inv('i3', 'b', 'Mangsir', [['t1', 1000]]),
    ]);
    expect(out).toEqual([]);
  });

  it('flags an annual fee billed twice in the year whatever the period', () => {
    const out = findPossibleDuplicates(catalog, [inv('i1', 'a', undefined, [['stat-a', 300]]), inv('i2', 'a', 'Poush', [['stat-b', 300]])]);
    expect(out).toHaveLength(1);
    expect(out[0].reason).toBe('one_time_repeat');
  });

  it('ignores drafts and cancelled invoices, and two lines on one invoice', () => {
    expect(findPossibleDuplicates(catalog, [
      inv('i1', 'a', 'Mangsir', [['t1', 1000]]), inv('i2', 'a', 'Mangsir', [['t2', 1000]], 'draft'), inv('i3', 'a', 'Mangsir', [['t2', 1000]], 'cancelled'),
    ])).toEqual([]);
    expect(findPossibleDuplicates(catalog, [inv('i1', 'a', 'Mangsir', [['t1', 500], ['t2', 500]])])).toEqual([]);
  });
});

describe('feeCleanupReport', () => {
  it('reports copies apart from dates, test records and grades with no tuition', () => {
    const catalog = [
      fee('a', { name: 'Lab', feeType: 'lab', effectiveFrom: '2026-01-01' }),
      fee('b', { name: 'lab', feeType: 'lab', effectiveFrom: '2026-02-01' }),
      fee('c', { name: 'Test fee', feeType: 'miscellaneous' }),
      fee('d', { gradeLevels: ['4', '5'] }),
      fee('e', { name: 'Old', isActive: false, feeType: 'lab' }),
    ];
    const report = feeCleanupReport(catalog, ['3', '4', '5']);
    expect(report.sameNameCopies).toEqual([{ name: 'lab', feeStructureIds: ['a', 'b'] }]);
    expect(report.testRecords).toEqual([{ feeStructureId: 'c', name: 'Test fee' }]);
    expect(report.gradesWithoutTuition).toEqual(['3']);
  });

  it('treats a tuition fee with no grades as covering every grade', () => {
    expect(feeCleanupReport([fee('a', { gradeLevels: [] })], ['1', '2']).gradesWithoutTuition).toEqual([]);
  });
});
