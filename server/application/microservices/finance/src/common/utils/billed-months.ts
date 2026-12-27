import { BadRequestException } from '@nestjs/common';
import { gregorianToBs } from '@aibrains/shared-types';
import type { CalendarSystem } from '../../invoices/invoice-totals';
import { billedPeriodOf } from '../services/pro-rate.service';
import { FinanceErrors } from '../errors/finance-errors';

/** Any window: a month's number is the same in every year. */
const ANY_YEARS = { startDate: '2026-01-01', endDate: '2027-12-31' };

/** The month number, in the school's calendar, that `date` (AD) falls in. */
export function monthNumberOf(date: string, calendarSystem: CalendarSystem): number {
  return calendarSystem === 'bikram_sambat' ? gregorianToBs(date.slice(0, 10)).month : Number(date.slice(5, 7));
}

/**
 * The month a billing-period label names, when it is a month of the school's
 * own calendar. A term, a quarter, free text or a month of the other calendar
 * (it straddles two school months) gives undefined.
 */
export function labelledMonth(label: string | undefined, calendarSystem: CalendarSystem): number | undefined {
  const period = billedPeriodOf(label, ANY_YEARS);
  if (period?.kind !== 'month') return undefined;
  const { start } = period.range;
  const firstOfItsMonth = calendarSystem === 'bikram_sambat' ? gregorianToBs(start).day === 1 : start.endsWith('-01');
  return firstOfItsMonth ? monthNumberOf(start, calendarSystem) : undefined;
}

export function assertMonthlyFeesBilled(
  fees: ReadonlyArray<{ name: string; frequency?: string }>,
  label: string | undefined,
  billed: { calendarSystem: CalendarSystem; months: ReadonlySet<number> },
): void {
  const monthly = fees.filter((fee) => fee.frequency === 'monthly');
  if (monthly.length === 0) return;
  const month = labelledMonth(label, billed.calendarSystem);
  if (month === undefined || billed.months.has(month)) return;
  throw new BadRequestException({
    code: FinanceErrors.MONTH_NOT_BILLED,
    message: `The school does not bill monthly fees for "${label}". Leave out ${monthly.map((f) => f.name).join(', ')}, or change the months the school bills.`,
  });
}
