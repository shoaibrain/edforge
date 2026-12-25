import { daysBetween, schoolDayOfStored } from '../common/utils/school-days';
import type { AccountFacts } from './account-report';
import type { StudentCollection } from '../collection-notes/promise-state';
import type { InstalmentPlanView } from '@aibrains/shared-types';

/** #1875 — who the accountant calls first, and why. Plain points, no model; every point has a reason code the screen words. */
export type FollowUpReasonCode =
  | 'DAYS_LATE'
  | 'NEVER_PAID'
  | 'NO_RECENT_PAYMENT'
  | 'PREVIOUS_DUES'
  | 'HIGH_BALANCE'
  | 'ON_AGREEMENT'
  | 'PROMISE_BROKEN'
  | 'PROMISE_PENDING'
  | 'PLAN_BROKEN'
  | 'ON_PLAN'
  | 'REMINDED_RECENTLY';

export interface FollowUpReason {
  code: FollowUpReasonCode;
  points: number;
  /** Days late, days since the last payment, or the balance: the figure the reason is about. */
  value?: number;
}

export type FollowUpPriority = 'high' | 'medium' | 'low' | 'none';

export interface FollowUp {
  priority: FollowUpPriority;
  score: number;
  reasons: FollowUpReason[];
}

export const FOLLOW_UP_GRACE_DAYS = 7;
export const FOLLOW_UP_HIGH = 60;
export const FOLLOW_UP_MEDIUM = 30;
const NO_PAYMENT_DAYS = 60;
export const REMINDER_QUIET_DAYS = 7;

const lateness = (days: number): number => (days > 90 ? 50 : days > 60 ? 40 : days > 30 ? 30 : days > FOLLOW_UP_GRACE_DAYS ? 15 : 5);

/** The median balance of the accounts that owe: "high" means at least double it. */
export function medianOwed(facts: Iterable<AccountFacts>): number {
  const owed = [...facts].map((f) => f.balance).filter((b) => b > 0).sort((a, b) => a - b);
  if (owed.length === 0) return 0;
  const mid = owed.length >> 1;
  return owed.length % 2 ? owed[mid] : (owed[mid - 1] + owed[mid]) / 2;
}

/**
 * Nothing is flagged unless the account owes money that is past due. An active
 * payment agreement or a pending promise lowers the score (the family has a
 * promise to keep) but does not hide the account; a broken promise raises it,
 * and a reminder sent in the last week lowers it so nobody is chased twice.
 */
export function followUpOf(f: AccountFacts, today: string, median: number, onAgreement: boolean, collection?: StudentCollection, plan?: InstalmentPlanView, timeZone?: string | null): FollowUp {
  if (!(f.balance > 0) || !(f.overdue > 0)) return { priority: 'none', score: 0, reasons: [] };
  const reasons: FollowUpReason[] = [];
  const late = f.oldestDaysLate ?? 0;
  if (late > 0) reasons.push({ code: 'DAYS_LATE', points: lateness(late), value: late });
  if ((f.account.totalPaid ?? 0) === 0) reasons.push({ code: 'NEVER_PAID', points: 20 });
  else if (f.account.lastPaymentDate) {
    const since = daysBetween(f.account.lastPaymentDate.slice(0, 10), today);
    if (since >= NO_PAYMENT_DAYS) reasons.push({ code: 'NO_RECENT_PAYMENT', points: 15, value: since });
  }
  if (f.previousDues > 0) reasons.push({ code: 'PREVIOUS_DUES', points: 10, value: f.previousDues });
  if (median > 0 && f.balance >= 2 * median) reasons.push({ code: 'HIGH_BALANCE', points: 10, value: f.balance });
  // An agreement and a healthy plan are the same promise to the family: only the larger reduction counts.
  if (onAgreement) reasons.push({ code: 'ON_AGREEMENT', points: -25 });
  if (plan?.state === 'broken') reasons.push({ code: 'PLAN_BROKEN', points: 25 });
  else if (plan?.state === 'active' && !onAgreement) reasons.push({ code: 'ON_PLAN', points: -20 });
  const promise = collection?.promise;
  if (promise?.state === 'broken') reasons.push({ code: 'PROMISE_BROKEN', points: 25, value: Math.max(1, daysBetween(promise.promisedDate, today)) });
  else if (promise?.state === 'pending') reasons.push({ code: 'PROMISE_PENDING', points: -15 });
  if (collection?.lastNotice) {
    const since = daysBetween(schoolDayOfStored(collection.lastNotice.sentAt, timeZone), today);
    if (since >= 0 && since < REMINDER_QUIET_DAYS) reasons.push({ code: 'REMINDED_RECENTLY', points: -10, value: since });
  }
  const score = Math.max(0, reasons.reduce((s, r) => s + r.points, 0));
  const priority: FollowUpPriority = score >= FOLLOW_UP_HIGH ? 'high' : score >= FOLLOW_UP_MEDIUM ? 'medium' : score > 0 ? 'low' : 'none';
  return { priority, score, reasons };
}
