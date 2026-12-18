import { BILLED_STATUSES, billedChargeOf } from '../common/metrics/finance-definitions';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { AcademicYearRow } from '../common/services/identity-client.service';
import { addDays, daysBetween } from '../common/utils/school-days';

/** #1501 — how much of last year's bills had been paid at the same point of that year. */
export interface LastYearSameDate {
  /** Paid on the bills ÷ billed, 0..1, both as they stood on `asOf`. */
  paidShare: number;
  /** The day of last year that matches today: as many days after its start as today is after this year's; its last day once this year is over. */
  asOf: string;
  /** Last year's name. */
  academicYear: string;
}

export interface LastYearSameDateInput {
  years: AcademicYearRow[];
  /** The year asked for; without one, the year holding `today`. */
  academicYearId?: string;
  /** The school's today, YYYY-MM-DD. */
  today: string;
  invoices: InvoiceEntity[];
  payments: PaymentEntity[];
  /** The school's day of a stored date or timestamp. */
  dayOf: (value: string | undefined) => string | undefined;
}

// A payment refunded after the cutoff was still money in on the cutoff day.
const PAID_STATUSES = new Set(['completed', 'partially_refunded', 'refunded']);

/**
 * Billed is each bill's charge as it stands now: a credit or write-off given
 * after the cutoff still counts. Null when there is no previous year, the
 * year has not started, or last year had billed nothing by then.
 */
export function lastYearSameDate(input: LastYearSameDateInput): LastYearSameDate | null {
  const { years, today } = input;
  const dated = years.filter((y): y is AcademicYearRow & { startDate: string; endDate: string } => !!y.startDate && !!y.endDate);
  const year = input.academicYearId
    ? dated.find((y) => y.yearId === input.academicYearId)
    : dated.find((y) => y.startDate.slice(0, 10) <= today && today <= y.endDate.slice(0, 10));
  if (!year) return null;
  const start = year.startDate.slice(0, 10);
  if (today < start) return null;
  const previous = dated
    .filter((y) => y.yearId !== year.yearId && y.endDate.slice(0, 10) < start)
    .sort((a, b) => b.endDate.localeCompare(a.endDate))[0];
  if (!previous) return null;

  const previousEnd = previous.endDate.slice(0, 10);
  const shifted = today < year.endDate.slice(0, 10) ? addDays(previous.startDate, daysBetween(start, today)) : previousEnd;
  const asOf = shifted < previousEnd ? shifted : previousEnd;

  let billedPaisa = 0;
  const bills = new Set<string>();
  for (const inv of input.invoices) {
    if (inv.academicYear !== previous.name || !BILLED_STATUSES.has(inv.status)) continue;
    const on = (inv.postedDate ?? inv.issuedDate)?.slice(0, 10);
    if (!on || on > asOf) continue;
    billedPaisa += Math.round(billedChargeOf(inv) * 100);
    bills.add(inv.invoiceId);
  }
  if (billedPaisa <= 0) return null;

  let paidPaisa = 0;
  for (const pay of input.payments) {
    if (!PAID_STATUSES.has(pay.status) || !(pay.amount > 0)) continue;
    const day = input.dayOf(pay.paidAt || pay.createdAt);
    if (!day || day > asOf) continue;
    const refunded = (pay.refunds ?? []).reduce((sum, r) => {
      const on = input.dayOf(r.refundedAt || r.createdAt);
      return r.status === 'completed' && on && on <= asOf ? sum + r.amount : sum;
    }, 0);
    const kept = Math.max(0, pay.amount - refunded) / pay.amount;
    const legs = pay.applications ?? (pay.invoiceId ? [{ targetType: 'invoice' as const, invoiceId: pay.invoiceId, amount: pay.amount }] : []);
    for (const leg of legs) {
      if (leg.targetType === 'invoice' && bills.has(leg.invoiceId)) paidPaisa += Math.round(leg.amount * kept * 100);
    }
  }

  return {
    paidShare: Math.min(1, Math.round((paidPaisa / billedPaisa) * 10000) / 10000),
    asOf,
    academicYear: previous.name,
  };
}
