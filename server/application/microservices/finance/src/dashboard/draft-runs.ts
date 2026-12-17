import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { billingPeriodKeyOf } from '../common/utils/billing-period';
import { fromPaisa, toPaisa } from '../common/utils/money';

/** #1612 — one billing run still in draft: a grade and the period it bills. */
export interface DraftRun {
  gradeLevel: string;
  /** The period label as the run wrote it; absent on a draft without one. */
  billingPeriod?: string;
  /** `YYYY-MM` of the period's first day, when the label names a month, quarter or term of the year. */
  month?: string;
  count: number;
  amount: number;
}

type DraftInvoice = Pick<InvoiceEntity, 'grandTotal' | 'billingPeriod' | 'billingPeriodKey' | 'billingPeriodRange'> & { gradeLevel?: string };

/** A run while it is being counted: the amount kept in paisa so the sum is exact. */
export interface DraftRunTally extends Omit<DraftRun, 'amount'> {
  paisa: number;
}

export function addDraftRun(tallies: Map<string, DraftRunTally>, inv: DraftInvoice): void {
  const gradeLevel = inv.gradeLevel || 'Unknown';
  const periodKey = billingPeriodKeyOf(inv) ?? '';
  const key = `${gradeLevel}\u0000${periodKey}`;
  let run = tallies.get(key);
  if (!run) {
    const month = inv.billingPeriodRange?.slice(0, 7);
    run = {
      gradeLevel,
      ...(inv.billingPeriod ? { billingPeriod: inv.billingPeriod } : {}),
      ...(month && /^\d{4}-\d{2}$/.test(month) ? { month } : {}),
      count: 0,
      paisa: 0,
    };
    tallies.set(key, run);
  }
  run.count++;
  run.paisa += toPaisa(inv.grandTotal ?? 0);
}

const collator = new Intl.Collator('en', { numeric: true });

/** Oldest month first (runs with no known month last), then grade in the school's natural order. */
export function sortDraftRuns(tallies: Map<string, DraftRunTally>): DraftRun[] {
  return [...tallies.values()]
    .map(({ paisa, ...run }) => ({ ...run, amount: fromPaisa(paisa) }))
    .sort(
      (a, b) =>
        (a.month ?? '\uffff').localeCompare(b.month ?? '\uffff') ||
        collator.compare(a.gradeLevel, b.gradeLevel) ||
        (a.billingPeriod ?? '').localeCompare(b.billingPeriod ?? ''),
    );
}
