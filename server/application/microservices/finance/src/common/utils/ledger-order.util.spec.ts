import { inWriteOrder } from './ledger-order.util';
import type { LedgerEntryEntity } from '../entities/ledger-entry.entity';

function entry(
  id: string,
  fields: { date?: string; createdAt: string; seq?: number; debit?: number; credit?: number; balance: number },
): LedgerEntryEntity {
  return {
    entryId: id,
    date: fields.date ?? '2026-11-11',
    createdAt: fields.createdAt,
    ...(fields.seq !== undefined ? { seq: fields.seq } : {}),
    debit: fields.debit ?? 0,
    credit: fields.credit ?? 0,
    balance: fields.balance,
  } as LedgerEntryEntity;
}

const ids = (entries: LedgerEntryEntity[]) => entries.map((e) => e.entryId);

/** Every permutation, so the result never depends on how the index returned the rows. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

describe('inWriteOrder', () => {
  it('orders by date, then by the time each entry was written', () => {
    const a = entry('a', { date: '2026-11-10', createdAt: '2026-11-10T09:00:00.000Z', debit: 900, balance: 900 });
    const b = entry('b', { createdAt: '2026-11-11T05:00:00.000Z', debit: 4000, balance: 4900 });
    const c = entry('c', { createdAt: '2026-11-11T06:00:00.000Z', credit: 1000, balance: 3900 });
    for (const input of permutations([a, b, c])) {
      expect(ids(inWriteOrder(input))).toEqual(['a', 'b', 'c']);
    }
  });

  it('orders the entries of one transaction by seq', () => {
    const t = '2026-11-11T07:00:00.000Z';
    const legs = [
      entry('leg0', { createdAt: t, seq: 0, credit: 2000, balance: 3000 }),
      entry('leg1', { createdAt: t, seq: 1, credit: 1000, balance: 2000 }),
      entry('leg2', { createdAt: t, seq: 2, credit: 500, balance: 1500 }),
    ];
    for (const input of permutations(legs)) {
      expect(ids(inWriteOrder(input))).toEqual(['leg0', 'leg1', 'leg2']);
    }
  });

  it('chains legacy entries that share a millisecond by their stored balances, from the opening balance', () => {
    const t = '2026-11-11T08:00:00.000Z';
    const first = entry('invoice', { createdAt: t, debit: 500, balance: 1500 });
    const second = entry('payment', { createdAt: t, credit: 200, balance: 1300 });
    for (const input of permutations([first, second])) {
      expect(ids(inWriteOrder(input, 1000))).toEqual(['invoice', 'payment']);
    }
  });

  it('keeps a void on a written-off invoice in the order written: negative credit, then negative debit', () => {
    // Start 1000. The void returns 100 (credit −100 → 1100), then the
    // written-off invoice's reversal takes it back (debit −100 → 1000).
    // Read the other way round, the balance would dip to 900, a value it never had.
    const t = '2026-11-11T09:00:00.000Z';
    const voided = entry('void', { createdAt: t, credit: -100, balance: 1100 });
    const reversal = entry('writeoff-reversal', { createdAt: t, debit: -100, balance: 1000 });
    for (const input of permutations([voided, reversal])) {
      expect(ids(inWriteOrder(input, 1000))).toEqual(['void', 'writeoff-reversal']);
    }
  });

  it('finds the start of a legacy group when a page opens inside it (no opening balance)', () => {
    const t = '2026-11-11T10:00:00.000Z';
    const group = [
      entry('g1', { createdAt: t, debit: 300, balance: 2300 }),
      entry('g2', { createdAt: t, credit: 100, balance: 2200 }),
      entry('g3', { createdAt: t, credit: 50, balance: 2150 }),
    ];
    for (const input of permutations(group)) {
      expect(ids(inWriteOrder(input))).toEqual(['g1', 'g2', 'g3']);
    }
  });

  it('continues a legacy group from the balance the previous entry left', () => {
    const before = entry('before', { createdAt: '2026-11-11T11:00:00.000Z', debit: 1000, balance: 1000 });
    const t = '2026-11-11T11:30:00.000Z';
    const x = entry('x', { createdAt: t, credit: 400, balance: 600 });
    const y = entry('y', { createdAt: t, debit: 250, balance: 850 });
    for (const input of permutations([before, x, y])) {
      expect(ids(inWriteOrder(input))).toEqual(['before', 'x', 'y']);
    }
  });

  it('keeps a day that mixes legacy entries and seq entries in write order', () => {
    const legacyT = '2026-11-11T12:00:00.000Z';
    const seqT = '2026-11-11T12:05:00.000Z';
    const all = [
      entry('legacy-a', { createdAt: legacyT, debit: 2000, balance: 2000 }),
      entry('legacy-b', { createdAt: legacyT, credit: 500, balance: 1500 }),
      entry('seq-0', { createdAt: seqT, seq: 0, credit: 1000, balance: 500 }),
      entry('seq-1', { createdAt: seqT, seq: 1, credit: 500, balance: 0 }),
    ];
    for (const input of permutations(all)) {
      expect(ids(inWriteOrder(input, 0))).toEqual(['legacy-a', 'legacy-b', 'seq-0', 'seq-1']);
    }
  });

  it('breaks an exact tie by entryId, so the order is deterministic', () => {
    const t = '2026-11-11T13:00:00.000Z';
    const a = entry('aaa', { createdAt: t, seq: 0, debit: 1, balance: 1 });
    const b = entry('bbb', { createdAt: t, seq: 0, debit: 1, balance: 2 });
    expect(ids(inWriteOrder([b, a]))).toEqual(['aaa', 'bbb']);
    expect(ids(inWriteOrder([a, b]))).toEqual(['aaa', 'bbb']);
  });

  it('does not change the input array', () => {
    const input = [
      entry('late', { createdAt: '2026-11-11T15:00:00.000Z', debit: 1, balance: 2 }),
      entry('early', { createdAt: '2026-11-11T14:00:00.000Z', debit: 1, balance: 1 }),
    ];
    inWriteOrder(input);
    expect(ids(input)).toEqual(['late', 'early']);
  });
});
