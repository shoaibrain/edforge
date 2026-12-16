import { addMoney, subMoney, toPaisa, fromPaisa, isWholePaisa } from '../common/utils/money';
import { addDays, daysBetween } from '../common/utils/school-days';

export const MIN_INSTALMENTS = 2;
export const MAX_INSTALMENTS = 12;
export const MAX_PLAN_DAYS = 180;
export const DEFAULT_GRACE_DAYS = 3;
const MAX_AMOUNT = 100_000_000;

export interface InstalmentInput {
  dueDate: string;
  amount: number;
}

export type InstalmentState = 'kept' | 'upcoming' | 'due' | 'late';
export type PlanState = 'active' | 'completed' | 'broken';

export interface InstalmentStatus extends InstalmentInput {
  seq: number;
  state: InstalmentState;
  /** What still has to be paid for this instalment's running total to be met; 0 once kept. */
  owed: number;
}

export interface PlanStatus {
  state: PlanState;
  instalments: InstalmentStatus[];
  paidSincePlan: number;
  remaining: number;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const isRealDay = (v: string): boolean => {
  if (!ISO_DAY.test(v)) return false;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === v;
};

export type PlanProblem =
  | 'NOTHING_OWED'
  | 'COUNT_OUT_OF_RANGE'
  | 'AMOUNT_NOT_POSITIVE'
  | 'AMOUNT_NOT_WHOLE_PAISA'
  | 'DATE_INVALID'
  | 'DATES_NOT_ASCENDING'
  | 'DATE_OUT_OF_RANGE'
  | 'TOTAL_EXCEEDS_BALANCE';

/**
 * The first reason a plan cannot be made, or undefined when it can. Never throws.
 * Amounts are rupees; dates and `today` are Gregorian (AD) `YYYY-MM-DD` school-local days
 * (the caller converts "now" to the school's time zone), never Bikram Sambat.
 */
export function validatePlan(instalments: readonly InstalmentInput[], balance: number, today: string): PlanProblem | undefined {
  if (!Number.isFinite(balance) || !(balance > 0)) return 'NOTHING_OWED';
  if (instalments.length < MIN_INSTALMENTS || instalments.length > MAX_INSTALMENTS) return 'COUNT_OUT_OF_RANGE';
  if (instalments.some((i) => !Number.isFinite(i.amount) || !(i.amount > 0) || i.amount > MAX_AMOUNT)) return 'AMOUNT_NOT_POSITIVE';
  if (instalments.some((i) => !isWholePaisa(i.amount))) return 'AMOUNT_NOT_WHOLE_PAISA';
  if (!isRealDay(today) || instalments.some((i) => !isRealDay(i.dueDate))) return 'DATE_INVALID';
  for (let k = 1; k < instalments.length; k++) {
    if (instalments[k].dueDate <= instalments[k - 1].dueDate) return 'DATES_NOT_ASCENDING';
  }
  const first = daysBetween(today, instalments[0].dueDate);
  const last = daysBetween(today, instalments[instalments.length - 1].dueDate);
  if (Number.isNaN(first) || Number.isNaN(last) || first < 0 || last > MAX_PLAN_DAYS) return 'DATE_OUT_OF_RANGE';
  if (toPaisa(addMoney(...instalments.map((i) => i.amount))) > toPaisa(balance)) return 'TOTAL_EXCEEDS_BALANCE';
  return undefined;
}

/**
 * An even split of `total` into `count` parts in whole rupees, because families pay cash;
 * the last part takes the remainder, paisa included. Dates every `everyDays` from `firstDate`.
 * Empty when the total is under one rupee a part.
 */
export function evenSplit(total: number, count: number, firstDate: string, everyDays: number): InstalmentInput[] {
  if (!Number.isInteger(count) || count < MIN_INSTALMENTS || count > MAX_INSTALMENTS) return [];
  if (!Number.isFinite(total) || !(total > 0)) return [];
  const paisa = toPaisa(total);
  const base = Math.floor(paisa / 100 / count) * 100;
  if (base === 0) return [];
  return Array.from({ length: count }, (_, k) => ({
    dueDate: addDays(firstDate, k * everyDays),
    amount: fromPaisa(k === count - 1 ? paisa - base * (count - 1) : base),
  }));
}

/**
 * Where a plan stands today. Payments are measured against the account's lifetime
 * total when the plan was made, so an early or large payment covers later
 * instalments and a late catch-up clears a late flag. Nothing here reads invoices.
 */
export function planStatus(
  instalments: readonly InstalmentInput[],
  totalPaidAtPlan: number,
  totalPaidNow: number,
  today: string,
  graceDays = DEFAULT_GRACE_DAYS,
): PlanStatus {
  const paidSincePlan = Math.max(0, subMoney(totalPaidNow, totalPaidAtPlan));
  let target = 0;
  const out: InstalmentStatus[] = instalments.map((i, k) => {
    target = addMoney(target, i.amount);
    const state: InstalmentState =
      toPaisa(paidSincePlan) >= toPaisa(target) ? 'kept'
      : today > addDays(i.dueDate, graceDays) ? 'late'
      : today >= i.dueDate ? 'due'
      : 'upcoming';
    return { seq: k + 1, dueDate: i.dueDate, amount: i.amount, state, owed: state === 'kept' ? 0 : Math.max(0, subMoney(target, paidSincePlan)) };
  });
  const state: PlanState = out.some((i) => i.state === 'late') ? 'broken' : out.every((i) => i.state === 'kept') ? 'completed' : 'active';
  return { state, instalments: out, paidSincePlan, remaining: Math.max(0, subMoney(target, paidSincePlan)) };
}
