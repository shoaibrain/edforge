/**
 * FIN-8.1 property test: over random ledgers, the breakdown buckets add up
 * to the period totals to the paisa, and the totals equal the plain sums of
 * debits and credits that the statement reported before the breakdown.
 */
import type { LedgerEntryType } from '@aibrains/shared-types';
import { statementBreakdown } from './statement-breakdown';
import { addMoney, sumMoney, toPaisa } from '../common/utils/money';

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES: LedgerEntryType[] = ['invoice', 'payment', 'refund', 'adjustment', 'write_off', 'opening_balance'];

function randomAmount(rand: () => number): number {
  return Math.round(rand() * 5_000_000) / 100;
}

function randomEntry(rand: () => number) {
  const entryType = TYPES[Math.floor(rand() * TYPES.length)];
  const sign = rand() < 0.3 ? -1 : 1;
  const onDebit = rand() < 0.5;
  const amount = sign * randomAmount(rand);
  return { entryType, debit: onDebit ? amount : 0, credit: onDebit ? 0 : amount };
}

describe('statementBreakdown (property)', () => {
  it.each(Array.from({ length: 200 }, (_, i) => i + 1))('seed %i: the parts add up to the totals', (seed) => {
    const rand = mulberry32(seed);
    const entries = Array.from({ length: Math.floor(rand() * 60) }, () => randomEntry(rand));

    const b = statementBreakdown(entries);

    expect(toPaisa(b.periodCharges)).toBe(toPaisa(addMoney(b.grossCharges, b.adjustments, b.writeOffs)));
    expect(toPaisa(b.periodPayments)).toBe(
      toPaisa(addMoney(b.grossReceipts, b.creditAdjustments, b.voids, b.refunds)),
    );
    expect(b.periodCharges).toBe(sumMoney(entries, (e) => e.debit));
    expect(b.periodPayments).toBe(sumMoney(entries, (e) => e.credit));
  });

  it('puts each posting the services write in its bucket', () => {
    const b = statementBreakdown([
      { entryType: 'invoice', debit: 100, credit: 0 },
      { entryType: 'opening_balance', debit: 50, credit: 0 },
      { entryType: 'adjustment', debit: -20, credit: 0 },
      { entryType: 'write_off', debit: -30, credit: 0 },
      { entryType: 'payment', debit: 0, credit: 80 },
      { entryType: 'adjustment', debit: 0, credit: -10 },
      { entryType: 'refund', debit: 0, credit: -5 },
    ]);
    expect(b).toEqual({
      grossCharges: 150, adjustments: -20, writeOffs: -30,
      grossReceipts: 80, creditAdjustments: 0, voids: -10, refunds: -5,
      periodCharges: 100, periodPayments: 65,
    });
  });

  it('keeps a pre-FIN-6.2 opening reduction (a positive adjustment credit) out of receipts', () => {
    const b = statementBreakdown([
      { entryType: 'opening_balance', debit: 5000, credit: 0 },
      { entryType: 'payment', debit: 0, credit: 1000 },
      { entryType: 'adjustment', debit: 0, credit: 1500 },
      { entryType: 'adjustment', debit: 0, credit: -1000 },
    ]);
    expect(b).toMatchObject({
      grossReceipts: 1000,
      creditAdjustments: 1500,
      voids: -1000,
      periodPayments: 1500,
    });
  });
});
