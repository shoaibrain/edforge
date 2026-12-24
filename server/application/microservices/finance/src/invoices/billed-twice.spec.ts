import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import { toPaisa } from '../common/utils/money';
import { feeRuleFromCatalog, findBilledTwice, type BilledTwiceInvoice, type FeeRule } from './billed-twice';

function fee(id: string, o: Partial<FeeStructureEntity> = {}): FeeStructureEntity {
  return {
    feeStructureId: id, schoolId: 's', academicYear: '2083', name: 'Tuition', feeType: 'tuition', amount: 1000,
    currency: 'NPR', taxRate: 0, taxType: 'none', frequency: 'monthly', gradeLevels: ['4'], isActive: true,
    effectiveFrom: '2026-04-14', version: 1, ...o,
  } as FeeStructureEntity;
}

function inv(
  id: string,
  studentId: string,
  period: string | undefined,
  lines: Array<[string, number]>,
  o: Partial<BilledTwiceInvoice> = {},
): BilledTwiceInvoice {
  return {
    invoiceId: id, invoiceNumber: `N-${id}`, studentId, studentName: `Student ${studentId}`, status: 'issued',
    billingPeriod: period, issuedDate: '2026-05-01', amountPaid: 0,
    lineItems: lines.map(([feeStructureId, total]) => ({ feeStructureId, total })), ...o,
  } as BilledTwiceInvoice;
}

const plain: FeeRule = { feeKeyOf: (id) => id, onceFees: new Set(['admission']) };

describe('findBilledTwice', () => {
  it('pairs a fee billed twice in one period, keeping the oldest', () => {
    const out = findBilledTwice([
      inv('b', 'a', 'Mangsir 2083', [['tuition', 1500]], { issuedDate: '2026-06-01' }),
      inv('a', 'a', 'mangsir  2083', [['tuition', 1500]], { issuedDate: '2026-05-01' }),
    ], plain);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ reason: 'same_period', billingPeriodKey: 'mangsir 2083', extraMinor: 150000 });
    expect(out[0].keep.invoice.invoiceId).toBe('a');
    expect(out[0].extras.map((c) => c.invoice.invoiceId)).toEqual(['b']);
  });

  it('keeps the copy holding a payment, else an issued one before a draft', () => {
    const paid = findBilledTwice([
      inv('old', 'a', 'P', [['tuition', 100]], { issuedDate: '2026-01-01' }),
      inv('paid', 'a', 'P', [['tuition', 100]], { issuedDate: '2026-02-01', amountPaid: 50, status: 'partially_paid' }),
    ], plain);
    expect(paid[0].keep.invoice.invoiceId).toBe('paid');
    const draft = findBilledTwice([
      inv('d', 'a', 'P', [['tuition', 100]], { issuedDate: '2026-01-01', status: 'draft' }),
      inv('i', 'a', 'P', [['tuition', 100]], { issuedDate: '2026-03-01' }),
    ], plain);
    expect(draft[0].keep.invoice.invoiceId).toBe('i');
  });

  it('a once-billed fee clashes across periods; a recurring one does not', () => {
    const out = findBilledTwice([
      inv('1', 'a', 'Baisakh', [['admission', 500], ['tuition', 100]]),
      inv('2', 'a', 'Jestha', [['admission', 500], ['tuition', 100]]),
    ], plain);
    expect(out.map((g) => [g.feeKey, g.reason])).toEqual([['admission', 'one_time_repeat']]);
  });

  it('ignores cancelled and written-off invoices, other students, and a recurring fee with no period', () => {
    expect(findBilledTwice([
      inv('1', 'a', 'P', [['tuition', 100]]),
      inv('2', 'a', 'P', [['tuition', 100]], { status: 'cancelled' }),
      inv('3', 'a', 'P', [['tuition', 100]], { status: 'written_off' }),
      inv('4', 'b', 'P', [['tuition', 100]]),
      inv('5', 'a', undefined, [['tuition', 100]]),
      inv('6', 'a', undefined, [['tuition', 100]]),
    ], plain)).toEqual([]);
  });

  it('counts drafts, and two lines of one fee on one invoice as one copy with both amounts', () => {
    const out = findBilledTwice([
      inv('1', 'a', 'P', [['tuition', 100.1], ['tuition', 0.2]]),
      inv('2', 'a', 'P', [['tuition', 100.3]], { status: 'draft', issuedDate: '2026-09-01' }),
    ], plain);
    expect(out[0].copies.map((c) => c.amountMinor)).toEqual([10030, 10030]);
  });

  it('treats copies and versions of a fee as one fee, once-ness from the live row', () => {
    const rule = feeRuleFromCatalog([
      fee('t1'), fee('t2', { name: 'tuition ' }),
      fee('s1', { name: 'Stationery', feeType: 'miscellaneous', frequency: 'annual', isActive: false }),
      fee('s2', { name: 'Stationery', feeType: 'miscellaneous', frequency: 'annual', versionParentId: 's1' }),
    ]);
    expect(rule.feeKeyOf('t1')).toBe(rule.feeKeyOf('t2'));
    expect(rule.feeKeyOf('s2')).toBe(rule.feeKeyOf('s1'));
    expect(rule.onceFees.has(rule.feeKeyOf('s1'))).toBe(true);
    expect(rule.feeKeyOf('unknown')).toBe('unknown');
    const out = findBilledTwice([inv('1', 'a', 'P', [['t1', 1000]]), inv('2', 'a', 'P', [['t2', 1000]])], rule);
    expect(out[0].feeStructureIds).toEqual(['t1', 't2']);
  });
});

describe('findBilledTwice — amounts add up to the paisa (seeded property test)', () => {
  let seed = 20261223;
  const rand = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const STATUSES = ['draft', 'issued', 'partially_paid', 'paid', 'overdue', 'cancelled', 'written_off'] as const;
  const FEES = ['tuition', 'bus', 'admission', 'exam'];
  const rule: FeeRule = { feeKeyOf: (id) => id, onceFees: new Set(['admission', 'exam']) };

  it('for 3000 random sets: Σ extras = extraMinor, keep + extras = every copy, copies = the lines they came from', () => {
    for (let run = 0; run < 3000; run++) {
      const invoices: BilledTwiceInvoice[] = [];
      const n = 1 + Math.floor(rand() * 8);
      for (let i = 0; i < n; i++) {
        const lines: Array<[string, number]> = [];
        const m = 1 + Math.floor(rand() * 4);
        for (let j = 0; j < m; j++) lines.push([pick(FEES), Math.floor(rand() * 10_000_000) / 100]);
        invoices.push(inv(`i${i}`, pick(['a', 'b']), pick(['P1', 'p1 ', 'P2', undefined]), lines, {
          status: pick(STATUSES),
          issuedDate: `2026-0${1 + Math.floor(rand() * 9)}-1${Math.floor(rand() * 9)}`,
          amountPaid: rand() < 0.2 ? 10 : 0,
        }));
      }
      const groups = findBilledTwice(invoices, rule);
      for (const g of groups) {
        expect(g.copies.length).toBeGreaterThanOrEqual(2);
        expect(g.copies[0]).toBe(g.keep);
        expect(g.extras).toEqual(g.copies.slice(1));
        expect(g.extras.reduce((s, c) => s + c.amountMinor, 0)).toBe(g.extraMinor);
        expect(Number.isInteger(g.extraMinor)).toBe(true);
        for (const c of g.copies) {
          expect(['cancelled', 'written_off']).not.toContain(c.invoice.status);
          const fromLines = (c.invoice.lineItems ?? [])
            .filter((l) => l.feeStructureId === g.feeKey)
            .reduce((s, l) => s + toPaisa(l.total), 0);
          expect(c.amountMinor).toBe(fromLines);
        }
        const paid = g.copies.filter((c) => (c.invoice.amountPaid ?? 0) > 0);
        if (paid.length) expect(paid).toContain(g.keep);
      }
    }
  });
});
