import { addMoney, toPaisa, fromPaisa } from '../common/utils/money';
import { addDays, daysBetween } from '../common/utils/school-days';

export const MIN_INSTALMENTS = 2;
export const MAX_INSTALMENTS = 12;
export const MAX_PLAN_DAYS = 180;
export const DEFAULT_GRACE_DAYS = 3;

export interface InstalmentInput {
  dueDate: string;
  amount: number;
}

export type InstalmentState = 'kept' | 'upcoming' | 'due' | 'late';
export type PlanState = 'active' | 'completed' | 'broken';

export interface InstalmentStatus extends InstalmentInput {
  seq: number;
  state: InstalmentState;
}

export interface PlanStatus {
  state: PlanState;
  instalments: InstalmentStatus[];
  paidSincePlan: number;
  remaining: number;
}

export type PlanProblem =
  | 'NOTHING_OWED'
  | 'COUNT_OUT_OF_RANGE'
  | 'AMOUNT_NOT_POSITIVE'
  | 'DATES_NOT_ASCENDING'
  | 'DATE_OUT_OF_RANGE'
  | 'TOTAL_EXCEEDS_BALANCE';

/** The first reason a plan cannot be made, or undefined when it can. Amounts in rupees, dates are school-local ISO days. */
export function validatePlan(instalments: readonly InstalmentInput[], balance: number, today: string): PlanProblem | undefined {
  if (!(balance > 0)) return 'NOTHING_OWED';
  if (instalments.length < MIN_INSTALMENTS || instalments.length > MAX_INSTALMENTS) return 'COUNT_OUT_OF_RANGE';
  if (instalments.some((i) => !(toPaisa(i.amount) > 0))) return 'AMOUNT_NOT_POSITIVE';
  for (let k = 1; k < instalments.length; k++) {
    if (instalments[k].dueDate <= instalments[k - 1].dueDate) return 'DATES_NOT_ASCENDING';
  }
  const first = daysBetween(today, instalments[0].dueDate);
  const last = daysBetween(today, instalments[instalments.length - 1].dueDate);
  if (Number.isNaN(first) || Number.isNaN(last) || first < 0 || last > MAX_PLAN_DAYS) return 'DATE_OUT_OF_RANGE';
  if (toPaisa(addMoney(...instalments.map((i) => i.amount))) > toPaisa(balance)) return 'TOTAL_EXCEEDS_BALANCE';
  return undefined;
}

/** An even split of `total` into `count` parts in whole paisa; the last part takes the rounding. Dates every `everyDays` from `firstDate`. */
export function evenSplit(total: number, count: number, firstDate: string, everyDays: number): InstalmentInput[] {
  const paisa = toPaisa(total);
  const base = Math.floor(paisa / count);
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
  const paidSincePlan = Math.max(0, addMoney(totalPaidNow, -totalPaidAtPlan));
  let target = 0;
  const out: InstalmentStatus[] = instalments.map((i, k) => {
    target = addMoney(target, i.amount);
    const state: InstalmentState =
      toPaisa(paidSincePlan) >= toPaisa(target) ? 'kept'
      : today > addDays(i.dueDate, graceDays) ? 'late'
      : today >= i.dueDate ? 'due'
      : 'upcoming';
    return { seq: k + 1, dueDate: i.dueDate, amount: i.amount, state };
  });
  const state: PlanState = out.some((i) => i.state === 'late') ? 'broken' : out.every((i) => i.state === 'kept') ? 'completed' : 'active';
  return { state, instalments: out, paidSincePlan, remaining: Math.max(0, addMoney(target, -paidSincePlan)) };
}
