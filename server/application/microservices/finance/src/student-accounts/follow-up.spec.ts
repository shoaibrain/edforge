import { followUpOf, medianOwed } from './follow-up';
import type { AccountFacts } from './account-report';

const facts = (o: Partial<AccountFacts> & { paid?: number; last?: string | null } = {}): AccountFacts =>
  ({
    account: { studentId: 's1', totalPaid: o.paid ?? 1000, lastPaymentDate: o.last ?? '2083-01-01' } as AccountFacts['account'],
    balance: 5000,
    previousDues: 0,
    overdue: 5000,
    oldestDaysLate: 10,
    age: { notDue: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, d60plus: 0 },
    openInvoices: 1,
    ...o,
  }) as AccountFacts;

const TODAY = '2083-01-20';

describe('followUpOf', () => {
  it('flags nothing when nothing is past due', () => {
    expect(followUpOf(facts({ overdue: 0, oldestDaysLate: undefined }), TODAY, 5000, false)).toEqual({ priority: 'none', score: 0, reasons: [] });
    expect(followUpOf(facts({ balance: -100, overdue: 0 }), TODAY, 5000, false).priority).toBe('none');
  });

  it('weights lateness by tier and gives a short grace', () => {
    const score = (days: number) => followUpOf(facts({ oldestDaysLate: days, last: '2083-01-15' }), TODAY, 0, false).score;
    expect([score(3), score(8), score(31), score(61), score(91)]).toEqual([5, 15, 30, 40, 50]);
  });

  it('ranks a never-paid, long-late, high-balance family high, with every reason', () => {
    const r = followUpOf(facts({ oldestDaysLate: 95, paid: 0, last: null, balance: 40000, overdue: 40000, previousDues: 3000 }), TODAY, 5000, false);
    expect(r.priority).toBe('high');
    expect(r.reasons.map((x) => x.code)).toEqual(['DAYS_LATE', 'NEVER_PAID', 'PREVIOUS_DUES', 'HIGH_BALANCE']);
    expect(r.score).toBe(50 + 20 + 10 + 10);
  });

  it('adds a reason when the last payment is 60 or more days ago', () => {
    const r = followUpOf(facts({ oldestDaysLate: 40, last: '2082-11-01' }), TODAY, 0, false);
    expect(r.reasons.find((x) => x.code === 'NO_RECENT_PAYMENT')?.value).toBe(80);
  });

  it('lowers the score for an active agreement but keeps the account listed', () => {
    const without = followUpOf(facts({ oldestDaysLate: 61, last: '2083-01-15' }), TODAY, 0, false);
    const withAg = followUpOf(facts({ oldestDaysLate: 61, last: '2083-01-15' }), TODAY, 0, true);
    expect(without.score - withAg.score).toBe(25);
    expect(withAg.reasons.some((x) => x.code === 'ON_AGREEMENT')).toBe(true);
  });

  it('never goes below zero and drops to none', () => {
    expect(followUpOf(facts({ oldestDaysLate: 1, last: '2083-01-15' }), TODAY, 0, true)).toMatchObject({ score: 0, priority: 'none' });
  });
});

describe('followUpOf with collection notes', () => {
  const base = () => facts({ oldestDaysLate: 61, last: '2083-01-15' });
  const col = (o: object) => ({ states: new Map(), ...o }) as any;

  it('a broken promise raises the score and a pending one lowers it', () => {
    const plain = followUpOf(base(), TODAY, 0, false).score;
    const broken = followUpOf(base(), TODAY, 0, false, col({ promise: { id: 'p', amount: 1, promisedDate: '2083-01-10', state: 'broken' } }));
    expect(broken.score - plain).toBe(25);
    expect(broken.reasons.find((r) => r.code === 'PROMISE_BROKEN')?.value).toBe(10);
    expect(plain - followUpOf(base(), TODAY, 0, false, col({ promise: { id: 'p', amount: 1, promisedDate: '2083-01-25', state: 'pending' } })).score).toBe(15);
  });

  it('a reminder in the last week lowers the score, an older one does not', () => {
    const plain = followUpOf(base(), TODAY, 0, false).score;
    expect(plain - followUpOf(base(), TODAY, 0, false, col({ lastNotice: { sentAt: '2083-01-17T05:00:00.000Z', channel: 'whatsapp' } })).score).toBe(10);
    expect(followUpOf(base(), TODAY, 0, false, col({ lastNotice: { sentAt: '2083-01-05T05:00:00.000Z', channel: 'whatsapp' } })).score).toBe(plain);
  });

  it('a kept or cancelled promise changes nothing', () => {
    const plain = followUpOf(base(), TODAY, 0, false).score;
    expect(followUpOf(base(), TODAY, 0, false, col({ promise: { id: 'p', amount: 1, promisedDate: '2083-01-10', state: 'kept' } })).score).toBe(plain);
  });
});

describe('medianOwed', () => {
  it('uses only accounts that owe', () => {
    expect(medianOwed([facts({ balance: 100 }), facts({ balance: 300 }), facts({ balance: -50 }), facts({ balance: 0 })])).toBe(200);
    expect(medianOwed([])).toBe(0);
  });
});
