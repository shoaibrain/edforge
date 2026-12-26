import { ageBucketOf } from '../common/metrics/finance-definitions';
import { addMoney } from '../common/utils/money';
import { daysBetween } from '../common/utils/school-days';
import type { BillingAccount } from '@aibrains/shared-types';
import type { OpenInvoiceRow } from './open-invoices';

const OPEN = ['issued', 'partially_paid', 'overdue'];

export interface AgeBuckets {
  notDue: number;
  d1_30: number;
  d31_60: number;
  /** #1794: the dashboard's buckets; d60plus stays as their sum for older readers. */
  d61_90: number;
  d90plus: number;
  d60plus: number;
}

export interface AccountFacts {
  account: BillingAccount;
  balance: number;
  previousDues: number;
  /** Open-invoice money past due on `today`. */
  overdue: number;
  /** Days from the earliest past-due date to today; absent when nothing is past due. */
  oldestDaysLate?: number;
  nextDueDate?: string;
  age: AgeBuckets;
  openInvoices: number;
  familyId?: string;
  familyName?: string;
}

const emptyAge = (): AgeBuckets => ({ notDue: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, d60plus: 0 });

/**
 * Per account, the open invoices spread by how late they are on `today` (school
 * day) plus previous dues and the account balance. An account with a zero or
 * credit balance carries no lateness and no buckets: its credit covers them.
 */
export function buildAccountFacts(
  accounts: readonly BillingAccount[],
  rows: readonly OpenInvoiceRow[],
  schoolId: string,
  today: string,
): Map<string, AccountFacts> {
  const facts = new Map<string, AccountFacts>();
  for (const account of accounts) {
    facts.set(account.studentId, {
      account,
      balance: account.balance ?? 0,
      previousDues: account.openingBalanceRemaining ?? 0,
      overdue: 0,
      age: emptyAge(),
      openInvoices: 0,
    });
  }
  for (const inv of rows) {
    const f = facts.get(inv.studentId);
    if (!f || inv.schoolId !== schoolId || !OPEN.includes(inv.status) || !(inv.amountDue > 0)) continue;
    f.openInvoices++;
    if (f.balance <= 0) continue;
    const due = inv.dueDate?.slice(0, 10);
    if (!due) continue;
    const late = daysBetween(due, today);
    if (late > 0) {
      f.overdue = addMoney(f.overdue, inv.amountDue);
      f.oldestDaysLate = Math.max(f.oldestDaysLate ?? 0, late);
    } else if (!f.nextDueDate || due < f.nextDueDate) {
      f.nextDueDate = due;
    }
    const bucket = late <= 0 ? 'notDue' : ageBucketOf(late)!;
    f.age[bucket] = addMoney(f.age[bucket], inv.amountDue);
    if (late > 60) f.age.d60plus = addMoney(f.age.d60plus, inv.amountDue);
  }
  return facts;
}

const nameKey = (a: BillingAccount) => (a.studentFullName ?? a.studentName ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

export interface AccountsReport {
  owed: AgeBuckets & { total: number; previousDues: number };
  age: AgeBuckets;
  previousDues: number;
  byGrade: Array<{ gradeLevel: string; owed: number; late: number }>;
  advances: { amount: number; accounts: number };
  accounts: {
    total: number;
    owes: number;
    late: number;
    previousDues: number;
    onAgreement: number;
    nothingOwed: number;
    neverBilled: number;
    owesNeverPaid: number;
    over60: number;
  };
  possibleDuplicates: number;
}

export const isNeverBilled = (f: AccountFacts): boolean =>
  f.balance === 0 && (f.account.totalPaid ?? 0) === 0 && f.openInvoices === 0 && !(f.account.openingBalance ?? 0);

/** The school-wide summary figures of #1494 and #1502 from the accounts' facts. */
export function summarizeFacts(facts: Iterable<AccountFacts>, onAgreement: ReadonlySet<string> | undefined): AccountsReport {
  const age = emptyAge();
  const counts = { total: 0, owes: 0, late: 0, previousDues: 0, onAgreement: 0, nothingOwed: 0, neverBilled: 0, owesNeverPaid: 0, over60: 0 };
  const grades = new Map<string, { owed: number; late: number }>();
  const names = new Map<string, number>();
  let owedTotal = 0;
  let previousDues = 0;
  let advanceAmount = 0;
  let advanceAccounts = 0;

  for (const f of facts) {
    counts.total++;
    const grade = f.account.gradeLevel ?? '';
    const bucket = grades.get(grade) ?? { owed: 0, late: 0 };
    grades.set(grade, bucket);
    const key = `${nameKey(f.account)}|${grade}`;
    names.set(key, (names.get(key) ?? 0) + 1);
    if (onAgreement?.has(f.account.studentId)) counts.onAgreement++;
    if (f.balance < 0) {
      advanceAmount = addMoney(advanceAmount, -f.balance);
      advanceAccounts++;
    }
    if (f.balance > 0) {
      counts.owes++;
      owedTotal = addMoney(owedTotal, f.balance);
      bucket.owed = addMoney(bucket.owed, f.balance);
      bucket.late = addMoney(bucket.late, f.overdue);
      if ((f.account.totalPaid ?? 0) === 0) counts.owesNeverPaid++;
      for (const k of Object.keys(age) as Array<keyof AgeBuckets>) age[k] = addMoney(age[k], f.age[k]);
      if (f.previousDues > 0) {
        counts.previousDues++;
        previousDues = addMoney(previousDues, f.previousDues);
      }
    } else if (isNeverBilled(f)) counts.neverBilled++;
    else counts.nothingOwed++;
    if (f.overdue > 0) counts.late++;
    if ((f.oldestDaysLate ?? 0) > 60) counts.over60++;
  }

  const collator = new Intl.Collator('en', { numeric: true });
  return {
    owed: { total: owedTotal, ...age, previousDues },
    age,
    previousDues,
    byGrade: [...grades].sort(([a], [b]) => collator.compare(a, b)).map(([gradeLevel, v]) => ({ gradeLevel: gradeLevel || 'unassigned', ...v })),
    advances: { amount: advanceAmount, accounts: advanceAccounts },
    accounts: counts,
    possibleDuplicates: [...names.values()].filter((n) => n > 1).reduce((a, b) => a + b, 0),
  };
}

export const ACCOUNT_VIEW_FILTERS = ['late', 'over60', 'previousDues', 'gradeLevel', 'familyId', 'onAgreement', 'neverPaid'] as const;

export interface AccountViewQuery {
  late?: boolean;
  over60?: boolean;
  previousDues?: boolean;
  gradeLevel?: string;
  familyId?: string;
  onAgreement?: boolean;
  neverPaid?: boolean;
  hasOutstandingBalance?: boolean;
}

export type AccountViewSort = 'owed' | 'daysLate' | 'name' | 'lastName' | 'lastPayment';

export function matchesAccountView(f: AccountFacts, q: AccountViewQuery, onAgreement: ReadonlySet<string> | undefined): boolean {
  if (q.hasOutstandingBalance && !(f.balance > 0)) return false;
  if (q.late && !(f.overdue > 0)) return false;
  if (q.over60 && !((f.oldestDaysLate ?? 0) > 60)) return false;
  if (q.previousDues && !(f.previousDues > 0)) return false;
  if (q.gradeLevel && f.account.gradeLevel !== q.gradeLevel) return false;
  if (q.familyId && f.familyId !== q.familyId) return false;
  if (q.onAgreement && !onAgreement?.has(f.account.studentId)) return false;
  if (q.neverPaid && !((f.account.totalPaid ?? 0) === 0 && f.balance > 0)) return false;
  return true;
}

/** Highest first for `owed`, `daysLate`, `lastPayment` (latest first); A to Z for `name`. Ties by name, then id. */
export function sortAccountFacts(
  list: AccountFacts[],
  sort: AccountViewSort,
  lastNames?: ReadonlyMap<string, string>,
): AccountFacts[] {
  const nm = (f: AccountFacts) => (f.account.studentFullName ?? f.account.studentName ?? '').toLowerCase();
  // A student the roster cannot name sorts by the last word of the account's name.
  const family = (f: AccountFacts) => (lastNames?.get(f.account.studentId) ?? nm(f).trim().split(/\s+/).at(-1) ?? '').toLowerCase();
  const key = (f: AccountFacts): number | string =>
    sort === 'owed' ? Math.max(0, f.balance) : sort === 'daysLate' ? f.oldestDaysLate ?? -1 : sort === 'lastPayment' ? f.account.lastPaymentDate ?? '' : sort === 'lastName' ? family(f) : nm(f);
  return [...list].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka !== kb) return sort === 'name' || sort === 'lastName' ? (ka < kb ? -1 : 1) : ka < kb ? 1 : -1;
    return nm(a) < nm(b) ? -1 : nm(a) > nm(b) ? 1 : a.account.studentId < b.account.studentId ? -1 : 1;
  });
}
