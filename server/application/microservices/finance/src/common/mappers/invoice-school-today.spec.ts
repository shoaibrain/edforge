/**
 * #1793 — finance "today" is the school's day. Pinned at 2026-12-14T19:00Z =
 * 00:45 on 15 Dec in Kathmandu: an invoice due 14 Dec is overdue there.
 */
import { invoiceEntityToDto, isInvoiceOverdue, todayIsoDate } from './invoice.mapper';

describe('school today in finance (#1793)', () => {
  beforeAll(() => { jest.useFakeTimers().setSystemTime(new Date('2026-12-14T19:00:00Z')); });
  afterAll(() => { jest.useRealTimers(); });

  it('todayIsoDate is the date in the tenant timezone, UTC only without one', () => {
    expect(todayIsoDate('Asia/Kathmandu')).toBe('2026-12-15');
    expect(todayIsoDate(null)).toBe('2026-12-14');
  });

  it('an invoice due yesterday in Kathmandu is overdue on the school day, not yet on the UTC day', () => {
    const invoice = { dueDate: '2026-12-14', status: 'issued' } as const;
    expect(isInvoiceOverdue(invoice as never, todayIsoDate('Asia/Kathmandu'))).toBe(true);
    expect(isInvoiceOverdue(invoice as never, todayIsoDate(null))).toBe(false);
    const entity = { invoiceId: 'i', dueDate: '2026-12-14', status: 'issued', lineItems: [] } as never;
    expect(invoiceEntityToDto(entity, { today: todayIsoDate('Asia/Kathmandu') }).isOverdue).toBe(true);
  });
});
