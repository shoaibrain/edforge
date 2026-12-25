/**
 * #2366 — the split of one online payment over several bills: each bill takes
 * exactly its chosen amount, the parts sum to the payment to the paisa, and
 * no bill is given more than it owes, at start or on confirmation.
 */
import { FinanceErrors } from '../common/errors/finance-errors';
import { fromPaisa, toPaisa } from '../common/utils/money';
import { assertSplitStillFits, planMultiBillSplit, type SplitBill } from './multi-bill-split';

const bill = (n: number, amountDue: number, over: Partial<SplitBill> = {}): SplitBill => ({
  invoiceId: `inv-${n}`,
  invoiceNumber: `INV-${String(n).padStart(4, '0')}`,
  status: 'issued',
  amountDue,
  dueDate: `2026-0${(n % 9) + 1}-10`,
  ...over,
});

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err: any) {
    return err.response?.code;
  }
  return undefined;
};

describe('planMultiBillSplit', () => {
  it('gives each bill its chosen amount, oldest due date first', () => {
    const bills = [bill(3, 4100), bill(1, 3200.5), bill(2, 900)];
    const plan = planMultiBillSplit(7000.5, bills, [
      { invoiceId: 'inv-3', amount: 4100 },
      { invoiceId: 'inv-1', amount: 2000.5 },
      { invoiceId: 'inv-2', amount: 900 },
    ]);
    expect(plan).toEqual([
      { targetType: 'invoice', invoiceId: 'inv-1', amount: 2000.5 },
      { targetType: 'invoice', invoiceId: 'inv-2', amount: 900 },
      { targetType: 'invoice', invoiceId: 'inv-3', amount: 4100 },
    ]);
  });

  it('refuses an amount above what a bill owes now with 409', () => {
    expect(code(() => planMultiBillSplit(5000, [bill(1, 4000), bill(2, 999.99)], [
      { invoiceId: 'inv-1', amount: 4000 },
      { invoiceId: 'inv-2', amount: 1000 },
    ]))).toBe(FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE);
  });

  it('refuses a total that is not the sum, by one paisa', () => {
    expect(code(() => planMultiBillSplit(5000.01, [bill(1, 4000), bill(2, 1000)], [
      { invoiceId: 'inv-1', amount: 4000 },
      { invoiceId: 'inv-2', amount: 1000 },
    ]))).toBe(FinanceErrors.PAYMENT_EXCEEDS_ALLOCATABLE);
  });

  it('refuses a paid, cancelled or written-off bill', () => {
    const chosen = [{ invoiceId: 'inv-1', amount: 10 }, { invoiceId: 'inv-2', amount: 10 }];
    expect(code(() => planMultiBillSplit(20, [bill(1, 0, { status: 'paid' }), bill(2, 10)], chosen))).toBe(FinanceErrors.INVOICE_ALREADY_PAID);
    expect(code(() => planMultiBillSplit(20, [bill(1, 10, { status: 'cancelled' }), bill(2, 10)], chosen))).toBe(FinanceErrors.INVOICE_CANCELLED);
    expect(code(() => planMultiBillSplit(20, [bill(1, 10, { status: 'written_off' }), bill(2, 10)], chosen))).toBe(FinanceErrors.INVOICE_CANCELLED);
  });

  it('refuses one bill, a repeated bill, a zero amount and a fraction of a paisa', () => {
    const bills = [bill(1, 100), bill(2, 100)];
    expect(code(() => planMultiBillSplit(10, bills, [{ invoiceId: 'inv-1', amount: 10 }]))).toBe(FinanceErrors.INVALID_PAYMENT_APPLICATIONS);
    expect(code(() => planMultiBillSplit(20, bills, [{ invoiceId: 'inv-1', amount: 10 }, { invoiceId: 'inv-1', amount: 10 }]))).toBe(FinanceErrors.INVALID_PAYMENT_APPLICATIONS);
    expect(code(() => planMultiBillSplit(10, bills, [{ invoiceId: 'inv-1', amount: 10 }, { invoiceId: 'inv-2', amount: 0 }]))).toBe(FinanceErrors.INVALID_PAYMENT_APPLICATIONS);
    expect(code(() => planMultiBillSplit(10.005, bills, [{ invoiceId: 'inv-1', amount: 10 }, { invoiceId: 'inv-2', amount: 0.005 }]))).toBe(FinanceErrors.INVALID_PAYMENT_APPLICATIONS);
  });

  it('property: over 5000 generated payments the parts sum to the payment to the paisa and no bill is over-applied', () => {
    const rand = seeded(2366);
    for (let run = 0; run < 5000; run++) {
      const count = 2 + Math.floor(rand() * 19);
      const bills: SplitBill[] = [];
      const chosen: { invoiceId: string; amount: number }[] = [];
      let totalPaisa = 0;
      for (let i = 0; i < count; i++) {
        const duePaisa = 1 + Math.floor(rand() * 5_000_000);
        const takePaisa = 1 + Math.floor(rand() * duePaisa);
        bills.push(bill(i, fromPaisa(duePaisa), { status: rand() < 0.5 ? 'issued' : 'partially_paid', dueDate: `2026-${String(1 + Math.floor(rand() * 12)).padStart(2, '0')}-01` }));
        chosen.push({ invoiceId: `inv-${i}`, amount: fromPaisa(takePaisa) });
        totalPaisa += takePaisa;
      }
      const amount = fromPaisa(totalPaisa);
      const plan = planMultiBillSplit(amount, bills, chosen);

      expect(plan).toHaveLength(count);
      expect(plan.reduce((s, a) => s + toPaisa(a.amount), 0)).toBe(toPaisa(amount));
      const dueById = new Map(bills.map((b) => [b.invoiceId, toPaisa(b.amountDue)]));
      const chosenById = new Map(chosen.map((c) => [c.invoiceId, toPaisa(c.amount)]));
      for (const a of plan) {
        expect(toPaisa(a.amount)).toBe(chosenById.get(a.invoiceId));
        expect(toPaisa(a.amount)).toBeLessThanOrEqual(dueById.get(a.invoiceId)!);
      }
      expect(() => assertSplitStillFits(plan, bills)).not.toThrow();

      // A bill paid down meanwhile below its share: the whole split is refused.
      const victim = plan[Math.floor(rand() * plan.length)];
      const shrunk = bills.map((b) => (b.invoiceId === victim.invoiceId
        ? { ...b, amountDue: fromPaisa(toPaisa(victim.amount) - 1), status: toPaisa(victim.amount) - 1 === 0 ? 'paid' : 'partially_paid' }
        : b));
      expect(code(() => assertSplitStillFits(plan, shrunk))).toBe(FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE);
    }
  });
});

describe('assertSplitStillFits', () => {
  const plan = [
    { targetType: 'invoice' as const, invoiceId: 'inv-1', amount: 4000 },
    { targetType: 'invoice' as const, invoiceId: 'inv-2', amount: 1000 },
  ];

  it('accepts bills that still owe at least their share', () => {
    expect(() => assertSplitStillFits(plan, [bill(1, 4000), bill(2, 1500, { status: 'overdue' })])).not.toThrow();
  });

  it('refuses a bill paid in full meanwhile', () => {
    expect(code(() => assertSplitStillFits(plan, [bill(1, 4000), bill(2, 0, { status: 'paid' })]))).toBe(FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE);
  });

  it('refuses a bill cancelled meanwhile, even if its due is untouched', () => {
    expect(code(() => assertSplitStillFits(plan, [bill(1, 4000, { status: 'cancelled' }), bill(2, 1000)]))).toBe(FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE);
  });

  it('refuses a missing bill', () => {
    expect(code(() => assertSplitStillFits(plan, [bill(1, 4000)]))).toBe(FinanceErrors.INVOICE_NOT_FOUND);
  });
});
