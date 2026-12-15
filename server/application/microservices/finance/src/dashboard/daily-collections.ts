import { addMoney } from '../common/utils/money';
import { addDays, daysBetween } from '../common/utils/school-days';

type Method = 'cash' | 'bank' | 'cheque' | 'wallet';

/** One school day of money in, net of refunds, by payment date (#1894). */
export interface DailyCollection {
  date: string;
  collected: number;
  paymentCount: number;
  byMethod: Record<Method, number>;
}

export interface CollectedPayment {
  /** The school's day of the payment. */
  day: string;
  /** Net of completed refunds. */
  amount: number;
  method: Method;
}

/** A month is at most this many days; anything longer is a bad range, not a graph. */
const MAX_DAYS = 62;

/**
 * Every calendar day from `from` to `to` (or today, if sooner) with what came
 * in that day, zero days included, so a bar graph has no gaps. Days with no
 * payments stay in the series; the screen decides how to draw an off day.
 * Empty when the range starts after today or is longer than a month.
 */
export function dailyCollections(
  payments: readonly CollectedPayment[],
  from: string,
  to: string,
  today: string,
): DailyCollection[] {
  const last = to < today ? to : today;
  const span = daysBetween(from, last);
  if (!(span >= 0) || span >= MAX_DAYS) return [];
  const days = new Map<string, DailyCollection>();
  for (let i = 0; i <= span; i++) {
    const date = addDays(from, i);
    days.set(date, { date, collected: 0, paymentCount: 0, byMethod: { cash: 0, bank: 0, cheque: 0, wallet: 0 } });
  }
  for (const p of payments) {
    const day = days.get(p.day);
    if (!day) continue;
    day.collected = addMoney(day.collected, p.amount);
    day.paymentCount++;
    day.byMethod[p.method] = addMoney(day.byMethod[p.method], p.amount);
  }
  return [...days.values()];
}
