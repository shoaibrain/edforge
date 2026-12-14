import { BadRequestException } from '@nestjs/common';
import { InvoicesService } from '../../invoices/invoices.service';
import { calculateDueDate, dueDateFromFees } from './due-date.util';

describe('calculateDueDate — billing rules (#1518)', () => {
  it('days_after_issue adds the days to the issue date', () => {
    expect(calculateDueDate({ type: 'days_after_issue', days: 15 }, '2026-12-20')).toBe('2027-01-04');
  });

  it('fixed_day_of_next_month lands in the month after the issue date, even when the day is still ahead', () => {
    expect(calculateDueDate({ type: 'fixed_day_of_next_month', dayOfMonth: 10 }, '2026-12-05')).toBe('2027-01-10');
    expect(calculateDueDate({ type: 'fixed_day_of_next_month', dayOfMonth: 10 }, '2026-12-25')).toBe('2027-01-10');
  });

  it('fixed_day_of_next_month clamps to the last day of a short month', () => {
    expect(calculateDueDate({ type: 'fixed_day_of_next_month', dayOfMonth: 28 }, '2027-01-31')).toBe('2027-02-28');
  });
});

describe('dueDateFromFees / InvoicesService.resolveDueDate (#1518)', () => {
  const service = new InvoicesService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any) as any;

  it('takes the earliest of the fees\' rules and ignores fees without one', () => {
    const fees = [
      { dueDateRule: { type: 'fixed_day_of_next_month' as const, dayOfMonth: 20 } },
      { dueDateRule: { type: 'days_after_issue' as const, days: 7 } },
      {},
    ];
    expect(dueDateFromFees(fees, '2026-12-14')).toBe('2026-12-21');
    expect(dueDateFromFees([{}], '2026-12-14')).toBeNull();
  });

  it('a typed due date always wins', () => {
    expect(service.resolveDueDate('2027-03-01', [{ dueDateRule: { type: 'days_after_issue', days: 7 } }], '2026-12-14')).toBe('2027-03-01');
  });

  it('no typed date and no rule is a 400 DUE_DATE_REQUIRED', () => {
    expect.assertions(2);
    try {
      service.resolveDueDate(undefined, [{}], '2026-12-14');
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      expect((e as BadRequestException).getResponse()).toMatchObject({ code: 'DUE_DATE_REQUIRED' });
    }
  });
});
