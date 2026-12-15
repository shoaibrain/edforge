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

describe('medianOwed', () => {
  it('uses only accounts that owe', () => {
    expect(medianOwed([facts({ balance: 100 }), facts({ balance: 300 }), facts({ balance: -50 }), facts({ balance: 0 })])).toBe(200);
    expect(medianOwed([])).toBe(0);
  });
});
