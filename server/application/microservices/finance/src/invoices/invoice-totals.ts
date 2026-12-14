import {
  bsToGregorian,
  getBsMonthDays,
  gregorianToBs,
  invoiceStatusEnum,
  type Invoice,
  type InvoiceStatus,
  type InvoiceTotalsFigure,
  type InvoiceTotalsMonthBy,
  type InvoiceTotalsResponse,
} from '@aibrains/shared-types';
import { fromPaisa, toPaisa } from '../common/utils/money';
import { isBilled } from '../common/metrics/finance-definitions';
import { billingPeriodKeyOf } from '../common/utils/billing-period';

export type CalendarSystem = InvoiceTotalsResponse['calendarSystem'];

type Summary = Pick<
  InvoiceTotalsResponse,
  'count' | 'billed' | 'collected' | 'owed' | 'byStatus' | 'open' | 'late' | 'byMonth' | 'byPeriod'
>;

const OPEN_STATUSES = new Set<InvoiceStatus>(['issued', 'partially_paid', 'overdue']);

interface Tally {
  count: number;
  billed: number;
  collected: number;
  owed: number;
}

const tally = (): Tally => ({ count: 0, billed: 0, collected: 0, owed: 0 });

/**
 * #1794: billed and collected follow the shared finance definitions — the
 * charge net of credits, and the money paid on it — and count only billed
 * invoices (issued, partially paid, paid, overdue). A per-status row reports
 * its own invoices' net charge, so a draft row still shows what it would bill.
 */
function add(t: Tally, inv: Invoice, open: boolean, byOwnStatus = false): void {
  t.count++;
  if (byOwnStatus || isBilled(inv)) {
    t.billed += toPaisa(inv.grandTotal ?? 0) - toPaisa(inv.amountCredited ?? 0);
    t.collected += toPaisa(inv.amountPaid ?? 0);
  }
  if (open) t.owed += toPaisa(inv.amountDue ?? 0);
}

const figure = (t: Tally): InvoiceTotalsFigure => ({
  count: t.count,
  billed: fromPaisa(t.billed),
  collected: fromPaisa(t.collected),
  owed: fromPaisa(t.owed),
});

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * The month `date` (an AD date) falls in, in the school's calendar: its
 * `YYYY-MM` key in that calendar and its first and last AD days. Undefined
 * for a date the calendar cannot place (not a date, or outside BS 2000–2090).
 */
export function calendarMonthOf(
  date: string | undefined,
  calendarSystem: CalendarSystem,
): { month: string; startDate: string; endDate: string } | undefined {
  const day = date?.slice(0, 10) ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const [year, month] = day.split('-').map(Number);
  if (calendarSystem === 'bikram_sambat') {
    try {
      const bs = gregorianToBs(day);
      return {
        month: `${bs.year}-${pad2(bs.month)}`,
        startDate: bsToGregorian(bs.year, bs.month, 1),
        endDate: bsToGregorian(bs.year, bs.month, getBsMonthDays(bs.year, bs.month)),
      };
    } catch {
      return undefined;
    }
  }
  if (month < 1 || month > 12) return undefined;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { month: day.slice(0, 7), startDate: `${day.slice(0, 7)}-01`, endDate: `${day.slice(0, 7)}-${pad2(lastDay)}` };
}

/** The figures of `GET …/invoices/totals` over the invoices the list returned. */
export function summarizeInvoiceTotals(
  invoices: readonly Invoice[],
  opts: { asOf: string; calendarSystem: CalendarSystem; monthBy: InvoiceTotalsMonthBy },
): Summary {
  const all = tally();
  const open = tally();
  const late = tally();
  const byStatus = new Map<InvoiceStatus, Tally>(invoiceStatusEnum.options.map((s) => [s, tally()]));
  const byMonth = new Map<string, Tally & { startDate: string; endDate: string }>();
  const months = new Map<string, ReturnType<typeof calendarMonthOf>>();
  const byPeriod = new Map<
    string,
    { billingPeriodKey: string; gradeLevel?: string; invoices: number; students: Set<string>; drafts: number }
  >();

  for (const inv of invoices) {
    const isOpen = OPEN_STATUSES.has(inv.status);
    add(all, inv, isOpen);
    const statusTally = byStatus.get(inv.status);
    if (statusTally) add(statusTally, inv, isOpen, true);
    if (isOpen) {
      add(open, inv, true);
      if (inv.dueDate && inv.dueDate.slice(0, 10) < opts.asOf) add(late, inv, true);
    }

    const date = (opts.monthBy === 'issued' ? inv.issuedDate : inv.dueDate)?.slice(0, 10);
    if (date && !months.has(date)) months.set(date, calendarMonthOf(date, opts.calendarSystem));
    const month = date ? months.get(date) : undefined;
    if (month) {
      const entry = byMonth.get(month.month) ?? { ...tally(), startDate: month.startDate, endDate: month.endDate };
      add(entry, inv, isOpen);
      byMonth.set(month.month, entry);
    }

    const periodKey = inv.status === 'cancelled' ? undefined : billingPeriodKeyOf(inv);
    if (periodKey) {
      const key = `${periodKey}\u0000${inv.gradeLevel ?? ''}`;
      const entry = byPeriod.get(key) ?? {
        billingPeriodKey: periodKey,
        ...(inv.gradeLevel ? { gradeLevel: inv.gradeLevel } : {}),
        invoices: 0,
        students: new Set<string>(),
        drafts: 0,
      };
      entry.invoices++;
      entry.students.add(inv.studentId);
      if (inv.status === 'draft') entry.drafts++;
      byPeriod.set(key, entry);
    }
  }

  return {
    ...figure(all),
    byStatus: [...byStatus].map(([status, t]) => ({ status, ...figure(t) })),
    open: figure(open),
    late: figure(late),
    byMonth: [...byMonth]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([month, t]) => ({ month, startDate: t.startDate, endDate: t.endDate, ...figure(t) })),
    byPeriod: [...byPeriod.values()]
      .sort((a, b) =>
        a.billingPeriodKey !== b.billingPeriodKey
          ? (a.billingPeriodKey < b.billingPeriodKey ? -1 : 1)
          : (a.gradeLevel ?? '').localeCompare(b.gradeLevel ?? ''))
      .map(({ students, ...rest }) => ({ ...rest, students: students.size })),
  };
}
