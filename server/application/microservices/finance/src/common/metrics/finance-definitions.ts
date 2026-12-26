/**
 * #1794 / epic #1797 — one written definition per finance figure. Every
 * endpoint that reports billed, collected, overdue, an age bucket or a
 * collection rate uses these, so the same school shows the same numbers on
 * every screen. Amounts in, amounts out; callers keep their own money maths.
 *
 * - Billed: issued bills (issued, partially paid, paid, overdue) at their
 *   charge net of credit notes and charge adjustments. A written-off bill is
 *   billed only for what was paid on it: the forgiven rest is a concession,
 *   like a credit, so billed = collected + owed always holds. Drafts and
 *   cancelled bills are not billed.
 * - Collected on bills: what was paid against those bills (`amountPaid`).
 *   Money for previous dues (opening balances) is a separate figure, never
 *   folded into it. All money in (any purpose, net of refunds) is
 *   "net collected" / "total collected" and is named so.
 * - Open: issued, partially paid or overdue with money still due.
 * - Overdue: open and past its due date on the school's today.
 * - Age: days past due on the school's today, in the buckets below.
 * - Collection rate: collected on bills ÷ billed, null when nothing is billed.
 * - Paid through: how far a family has paid with nothing owing behind it
 *   ({@link paidThroughOf}). A date, so each reader names the month in their
 *   own calendar.
 */

export const BILLED_STATUSES: ReadonlySet<string> = new Set(['issued', 'partially_paid', 'paid', 'overdue', 'written_off']);
export const OPEN_STATUSES: ReadonlySet<string> = new Set(['issued', 'partially_paid', 'overdue']);

interface BillLike {
  status: string;
  grandTotal?: number;
  amountCredited?: number;
  amountPaid?: number;
  amountDue?: number;
  dueDate?: string;
}

export const isBilled = (inv: Pick<BillLike, 'status'>): boolean => BILLED_STATUSES.has(inv.status);

/** What a bill charged: its total net of credits; for a written-off bill only the part that was paid. */
export function billedChargeOf(inv: BillLike): number {
  const charge = inv.status === 'written_off' ? (inv.amountPaid ?? 0) : (inv.grandTotal ?? 0) - (inv.amountCredited ?? 0);
  return Math.round(charge * 100) / 100;
}

/** The billed charge in currency units; 0 for a bill that is not billed. */
export function billedAmountOf(inv: BillLike): number {
  return isBilled(inv) ? billedChargeOf(inv) : 0;
}

export const isOpen = (inv: Pick<BillLike, 'status' | 'amountDue'>): boolean =>
  OPEN_STATUSES.has(inv.status) && (inv.amountDue ?? 0) > 0;

/** Open and past due on `today` (the school's day, YYYY-MM-DD). */
export const isOverdueOn = (inv: BillLike, today: string): boolean =>
  isOpen(inv) && !!inv.dueDate && inv.dueDate.slice(0, 10) < today;

export interface AgeBucketDefinition {
  key: 'd1_30' | 'd31_60' | 'd61_90' | 'd90plus';
  label: string;
  minDays: number;
  maxDays: number | null;
}

export const AGE_BUCKETS: readonly AgeBucketDefinition[] = [
  { key: 'd1_30', label: '1-30 days', minDays: 1, maxDays: 30 },
  { key: 'd31_60', label: '31-60 days', minDays: 31, maxDays: 60 },
  { key: 'd61_90', label: '61-90 days', minDays: 61, maxDays: 90 },
  { key: 'd90plus', label: '90+ days', minDays: 91, maxDays: null },
];

/** The age bucket of a bill `daysLate` days past due; undefined when it is not late. */
export function ageBucketOf(daysLate: number): AgeBucketDefinition['key'] | undefined {
  return AGE_BUCKETS.find((b) => daysLate >= b.minDays && (b.maxDays === null || daysLate <= b.maxDays))?.key;
}

/** Collected on bills ÷ billed as a percentage to two decimals; null when nothing is billed. */
export function collectionRateOf(collectedOnBills: number, billed: number): number | null {
  return billed > 0 ? Math.round((collectedOnBills / billed) * 10000) / 100 : null;
}

type DatedBill = Pick<BillLike, 'status' | 'amountDue'> & { billingPeriodRange?: string };

/**
 * The last day (YYYY-MM-DD) of the latest billed period with a paid bill that
 * ends before the earliest period still owing. A written-off bill is neither
 * owing nor paid, so it never moves the date. Undefined when there is no such
 * period, when previous dues are still owed (they are older than every bill),
 * or when a bill still owing names no dates and so cannot be placed.
 */
export function paidThroughOf(bills: DatedBill[], previousDuesOwed = 0): string | undefined {
  if (previousDuesOwed > 0) return undefined;
  const owing = bills.filter(isOpen);
  if (owing.some((b) => !b.billingPeriodRange)) return undefined;
  const firstOwed = owing.map((b) => b.billingPeriodRange!.split('..')[0]).sort()[0];
  return bills
    .filter((b) => isBilled(b) && b.status !== 'written_off' && !((b.amountDue ?? 0) > 0))
    .map((b) => b.billingPeriodRange?.split('..')[1])
    .filter((end): end is string => !!end && (!firstOwed || end < firstOwed))
    .sort()
    .pop();
}
