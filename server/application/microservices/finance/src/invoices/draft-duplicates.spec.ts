import { toPaisa } from '../common/utils/money';
import { findBilledTwice, type BilledTwiceInvoice, type FeeRule } from './billed-twice';
import { draftRunDuplicates } from './draft-duplicates';

function inv(id: string, studentId: string, lines: Array<[string, number]>, o: Partial<BilledTwiceInvoice> = {}): BilledTwiceInvoice {
  return {
    invoiceId: id, invoiceNumber: `N-${id}`, studentId, studentName: `Student ${studentId}`, status: 'draft',
    billingPeriod: 'Mangsir 2083', issuedDate: '2026-11-20', amountPaid: 0,
    lineItems: lines.map(([feeStructureId, total]) => ({ feeStructureId, total })), ...o,
  } as BilledTwiceInvoice;
}

const rule: FeeRule = { feeKeyOf: (id) => id, onceFees: new Set(['admission']) };
const names = (k: string) => ({ tuition: 'Tuition', admission: 'Admission', bus: 'Bus' })[k] ?? k;

function check(invoices: BilledTwiceInvoice[], runIds: string[], families: Record<string, string> = {}) {
  return draftRunDuplicates(findBilledTwice(invoices, rule), new Set(runIds), names, (s) => families[s]);
}

describe('draftRunDuplicates', () => {
  it('a run draft that meets an issued bill is extra, and families are counted once', () => {
    const out = check(
      [
        inv('issued-a', 'a', [['tuition', 1500]], { status: 'issued', issuedDate: '2026-11-01' }),
        inv('run-a', 'a', [['tuition', 1500], ['bus', 300]]),
        inv('issued-b', 'b', [['tuition', 1500]], { status: 'paid', amountPaid: 1500 }),
        inv('run-b', 'b', [['tuition', 1500]]),
        inv('run-c', 'c', [['tuition', 1500]]),
      ],
      ['run-a', 'run-b', 'run-c'],
      { a: 'fam-1', b: 'fam-1' },
    );
    expect(out).toMatchObject({ studentCount: 2, familyCount: 1, pairCount: 2, extraAmount: 3000 });
    expect(out.items[0]).toMatchObject({
      studentId: 'a', familyId: 'fam-1', feeName: 'Tuition', reason: 'same_period', billingPeriod: 'Mangsir 2083',
      keepInvoiceId: 'issued-a', extraAmount: 1500,
      draftInvoices: [{ invoiceId: 'run-a', status: 'draft', amount: 1500 }],
      clashingInvoices: [{ invoiceId: 'issued-a', status: 'issued', amount: 1500 }],
    });
  });

  it('a run draft is extra even when older than the other draft it meets', () => {
    const out = check(
      [inv('run', 'a', [['admission', 500]], { issuedDate: '2026-01-01' }), inv('other', 'a', [['admission', 500]], { billingPeriod: 'Poush', issuedDate: '2026-12-01' })],
      ['run'],
    );
    expect(out.items[0]).toMatchObject({ reason: 'one_time_repeat', keepInvoiceId: 'other', draftInvoices: [{ invoiceId: 'run' }] });
    expect(out.items[0].billingPeriod).toBeUndefined();
  });

  it('two run drafts alone: the older is kept; a student without a family counts as one', () => {
    const out = check([inv('r2', 'a', [['tuition', 10]], { issuedDate: '2026-11-21' }), inv('r1', 'a', [['tuition', 10]])], ['r1', 'r2']);
    expect(out).toMatchObject({ familyCount: 1, pairCount: 1, extraAmount: 10 });
    expect(out.items[0]).toMatchObject({ keepInvoiceId: 'r1', draftInvoices: [{ invoiceId: 'r2' }], clashingInvoices: [{ invoiceId: 'r1' }] });
    expect(out.items[0].familyId).toBeUndefined();
  });

  it('leaves out pairs with no run draft (those are the issued-bill report)', () => {
    const out = check([inv('i1', 'a', [['tuition', 10]], { status: 'issued' }), inv('i2', 'a', [['tuition', 10]], { status: 'issued' })], []);
    expect(out).toEqual({ studentCount: 0, familyCount: 0, pairCount: 0, extraAmount: 0, items: [] });
  });

  it('for 3000 random runs the totals add up to the paisa', () => {
    let seed = 2361;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    for (let r = 0; r < 3000; r++) {
      const invoices: BilledTwiceInvoice[] = [];
      const runIds: string[] = [];
      const n = 1 + Math.floor(rand() * 10);
      for (let i = 0; i < n; i++) {
        const inRun = rand() < 0.5;
        const lines: Array<[string, number]> = [];
        for (let j = 0, m = 1 + Math.floor(rand() * 3); j < m; j++) lines.push([pick(['tuition', 'bus', 'admission']), Math.floor(rand() * 5_000_000) / 100]);
        invoices.push(inv(`i${i}`, pick(['a', 'b', 'c']), lines, {
          status: inRun ? 'draft' : pick(['draft', 'issued', 'paid', 'overdue', 'cancelled']),
          billingPeriod: inRun ? 'Mangsir 2083' : pick(['Mangsir 2083', 'Poush 2083']),
          issuedDate: `2026-1${Math.floor(rand() * 3)}-0${1 + Math.floor(rand() * 9)}`,
        }));
        if (inRun) runIds.push(`i${i}`);
      }
      const out = check(invoices, runIds, { a: 'f1', b: 'f1' });
      let total = 0;
      for (const item of out.items) {
        const draftsMinor = item.draftInvoices.reduce((s, d) => s + toPaisa(d.amount), 0);
        expect(toPaisa(item.extraAmount)).toBe(draftsMinor);
        for (const d of item.draftInvoices) expect(runIds).toContain(d.invoiceId);
        expect(item.draftInvoices.length).toBeGreaterThan(0);
        expect(item.clashingInvoices.map((c) => c.invoiceId)).toContain(item.keepInvoiceId);
        total += draftsMinor;
      }
      expect(toPaisa(out.extraAmount)).toBe(total);
      expect(out.pairCount).toBe(out.items.length);
      expect(out.familyCount).toBeLessThanOrEqual(out.studentCount);
    }
  });
});
