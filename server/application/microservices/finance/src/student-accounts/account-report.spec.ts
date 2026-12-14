import { buildAccountFacts, matchesAccountView, sortAccountFacts, summarizeFacts, isNeverBilled } from './account-report';
import type { BillingAccount } from '@aibrains/shared-types';
import type { OpenInvoiceRow } from './open-invoices';

const TODAY = '2026-12-14';
const acct = (studentId: string, o: Partial<BillingAccount> = {}): BillingAccount =>
  ({ studentId, studentName: studentId, balance: 0, totalPaid: 0, lastPaymentDate: null, gradeLevel: '2', ...o }) as BillingAccount;
const row = (studentId: string, dueDate: string, amountDue: number, status = 'issued'): OpenInvoiceRow =>
  ({ studentId, schoolId: 's', status, amountDue, dueDate }) as OpenInvoiceRow;

describe('account report', () => {
  const accounts = [
    acct('a', { balance: 1500, totalPaid: 100, openingBalanceRemaining: 200, gradeLevel: '2' }),
    acct('b', { balance: 900, totalPaid: 0, gradeLevel: '3' }),
    acct('c', { balance: -400, totalPaid: 1000, gradeLevel: '3' }),
    acct('d', { balance: 0, totalPaid: 500, gradeLevel: '3' }),
    acct('e', { balance: 0, totalPaid: 0, gradeLevel: '2' }),
  ];
  const rows = [
    row('a', '2026-12-20', 300),
    row('a', '2026-12-10', 400),
    row('a', '2026-10-25', 600),
    row('b', '2026-09-01', 900, 'overdue'),
    row('c', '2026-10-01', 100),
  ];
  const facts = buildAccountFacts(accounts, rows, 's', TODAY);

  it('ages open invoices by days past due on the school day', () => {
    const a = facts.get('a')!;
    expect(a.age).toEqual({ notDue: 300, d1_30: 400, d31_60: 600, d61_90: 0, d90plus: 0, d60plus: 0 });
    expect(a.overdue).toBe(1000);
    expect(a.oldestDaysLate).toBe(50);
    expect(a.nextDueDate).toBe('2026-12-20');
    expect(facts.get('b')!.age).toMatchObject({ d61_90: 0, d90plus: 900, d60plus: 900 });
  });

  it('gives a credit balance no invoice buckets', () => {
    expect(facts.get('c')!.age).toEqual({ notDue: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, d60plus: 0 });
  });

  it('sums owed, advances, grades and account counts', () => {
    const r = summarizeFacts(facts.values(), new Set(['a']));
    expect(r.owed).toEqual({ total: 2400, notDue: 300, d1_30: 400, d31_60: 600, d61_90: 0, d90plus: 900, d60plus: 900, previousDues: 200 });
    expect(r.advances).toEqual({ amount: 400, accounts: 1 });
    expect(r.byGrade).toEqual([{ gradeLevel: '2', owed: 1500, late: 1000 }, { gradeLevel: '3', owed: 900, late: 900 }]);
    expect(r.accounts).toEqual({
      total: 5, owes: 2, late: 2, previousDues: 1, onAgreement: 1, nothingOwed: 2, neverBilled: 1, owesNeverPaid: 1, over60: 1,
    });
    expect(isNeverBilled(facts.get('e')!)).toBe(true);
  });

  it('counts children sharing a name and grade', () => {
    const twins = buildAccountFacts([acct('x', { studentName: 'Aakash Sah' }), acct('y', { studentName: 'aakash  sah' }), acct('z')], [], 's', TODAY);
    expect(summarizeFacts(twins.values(), undefined).possibleDuplicates).toBe(2);
  });

  it('filters and sorts', () => {
    const all = [...facts.values()];
    const ids = (list: typeof all) => list.map((f) => f.account.studentId);
    expect(ids(all.filter((f) => matchesAccountView(f, { late: true }, undefined)))).toEqual(['a', 'b']);
    expect(ids(all.filter((f) => matchesAccountView(f, { over60: true }, undefined)))).toEqual(['b']);
    expect(ids(all.filter((f) => matchesAccountView(f, { neverPaid: true }, undefined)))).toEqual(['b']);
    expect(ids(all.filter((f) => matchesAccountView(f, { previousDues: true, gradeLevel: '2' }, undefined)))).toEqual(['a']);
    expect(ids(all.filter((f) => matchesAccountView(f, { onAgreement: true }, new Set(['d']))))).toEqual(['d']);
    expect(ids(sortAccountFacts(all, 'owed')).slice(0, 2)).toEqual(['a', 'b']);
    expect(ids(sortAccountFacts(all, 'daysLate')).slice(0, 2)).toEqual(['b', 'a']);
    expect(ids(sortAccountFacts(all, 'name'))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});
