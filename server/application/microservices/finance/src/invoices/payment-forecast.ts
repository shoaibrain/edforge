import { fromPaisa, toPaisa } from '../common/utils/money';

export interface ForecastInvoice {
  invoiceId: string;
  studentId: string;
  status: string;
  grandTotal: number;
  amountCredited?: number;
  amountDue: number;
  dueDate: string;
}

/** One payment leg on an invoice, on the school day it was paid. */
export interface ForecastPayment {
  invoiceId: string;
  amount: number;
  day: string;
}

export interface ForecastDay {
  dueDate: string;
  openAmount: number;
  /** Open amount of families not already late, weighted by their on-time share. */
  likelyOnTime: number;
  /** Open amount of families that already have an overdue invoice. */
  atRisk: number;
  invoiceCount: number;
}

export interface PaymentForecast {
  items: ForecastDay[];
  /** Share of the school's past-year invoices paid by their due date; used for a family with no history. */
  schoolOnTimeShare: number | null;
  atRiskFamilies: number;
}

const CLOSED = new Set(['draft', 'cancelled', 'written_off']);

/**
 * A simple estimate: each family's share of its past-year invoices (due in
 * the 12 months before `today`) that were paid in full by their due date;
 * families already overdue today are at risk and not weighted. `familyOf`
 * maps a student to the paying family (the student when unknown).
 */
export function buildPaymentForecast(input: {
  today: string;
  upcoming: readonly ForecastInvoice[];
  overdue: readonly ForecastInvoice[];
  history: readonly ForecastInvoice[];
  payments: readonly ForecastPayment[];
  familyOf: (studentId: string) => string;
}): PaymentForecast {
  const paidByDay = new Map<string, ForecastPayment[]>();
  for (const p of input.payments) paidByDay.set(p.invoiceId, [...(paidByDay.get(p.invoiceId) ?? []), p]);

  const family = new Map<string, { total: number; onTime: number }>();
  let schoolTotal = 0;
  let schoolOnTime = 0;
  for (const inv of input.history) {
    if (CLOSED.has(inv.status) || inv.dueDate >= input.today) continue;
    const charge = toPaisa(inv.grandTotal) - toPaisa(inv.amountCredited ?? 0);
    if (charge <= 0) continue;
    const paidByDue = (paidByDay.get(inv.invoiceId) ?? []).filter((p) => p.day <= inv.dueDate).reduce((n, p) => n + toPaisa(p.amount), 0);
    const onTime = paidByDue >= charge ? 1 : 0;
    const key = input.familyOf(inv.studentId);
    const f = family.get(key) ?? { total: 0, onTime: 0 };
    f.total++;
    f.onTime += onTime;
    family.set(key, f);
    schoolTotal++;
    schoolOnTime += onTime;
  }
  const schoolOnTimeShare = schoolTotal > 0 ? schoolOnTime / schoolTotal : null;
  const lateFamilies = new Set(
    input.overdue.filter((inv) => !CLOSED.has(inv.status) && inv.amountDue > 0 && inv.dueDate < input.today).map((inv) => input.familyOf(inv.studentId)),
  );

  const days = new Map<string, { open: number; likely: number; risk: number; invoices: number }>();
  for (const inv of input.upcoming) {
    if (CLOSED.has(inv.status) || !(inv.amountDue > 0)) continue;
    const key = input.familyOf(inv.studentId);
    const day = days.get(inv.dueDate) ?? { open: 0, likely: 0, risk: 0, invoices: 0 };
    const due = toPaisa(inv.amountDue);
    day.open += due;
    day.invoices++;
    if (lateFamilies.has(key)) day.risk += due;
    else {
      const f = family.get(key);
      const share = f && f.total > 0 ? f.onTime / f.total : schoolOnTimeShare ?? 0;
      day.likely += Math.round(due * share);
    }
    days.set(inv.dueDate, day);
  }
  return {
    items: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([dueDate, d]) => ({
      dueDate, openAmount: fromPaisa(d.open), likelyOnTime: fromPaisa(d.likely), atRisk: fromPaisa(d.risk), invoiceCount: d.invoices,
    })),
    schoolOnTimeShare: schoolOnTimeShare === null ? null : Math.round(schoolOnTimeShare * 1000) / 1000,
    atRiskFamilies: lateFamilies.size,
  };
}
