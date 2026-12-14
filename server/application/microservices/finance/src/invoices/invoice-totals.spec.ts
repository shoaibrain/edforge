import type { Invoice } from '@aibrains/shared-types';
import { calendarMonthOf, summarizeInvoiceTotals } from './invoice-totals';

let seq = 0;
function invoice(overrides: Partial<Invoice>): Invoice {
  seq++;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    invoiceNumber: `INV-${seq}`,
    studentAccountId: 'acct-1',
    studentId: 'stu-1',
    studentName: 'Test Student',
    schoolId: 'school-1',
    schoolName: 'Test School',
    academicYear: '2083',
    lineItems: [],
    subtotal: 1000,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 1000,
    amountPaid: 0,
    amountDue: 1000,
    currency: 'NPR',
    dueDate: '2026-05-01',
    issuedDate: '2026-04-20',
    status: 'issued',
    createdAt: '2026-04-20T00:00:00Z',
    updatedAt: '2026-04-20T00:00:00Z',
    ...overrides,
  } as Invoice;
}

const opts = { asOf: '2026-05-20', calendarSystem: 'gregorian' as const, monthBy: 'due' as const };

describe('summarizeInvoiceTotals', () => {
  it('billed, collected and owed: drafts and cancelled bills are not billed, only open statuses owe', () => {
    const t = summarizeInvoiceTotals([
      invoice({ status: 'draft', grandTotal: 500, amountDue: 500 }),
      invoice({ status: 'issued', grandTotal: 1000.1, amountDue: 1000.1 }),
      invoice({ status: 'partially_paid', grandTotal: 1000.2, amountPaid: 400.1, amountDue: 600.1 }),
      invoice({ status: 'paid', grandTotal: 800, amountPaid: 800, amountDue: 0 }),
      invoice({ status: 'cancelled', grandTotal: 300, amountDue: 300 }),
    ], opts);

    expect(t).toMatchObject({ count: 5, billed: 2800.3, collected: 1200.1, owed: 1600.2 });
    expect(t.open).toEqual({ count: 2, billed: 2000.3, collected: 400.1, owed: 1600.2 });
  });

  it('byStatus: one row per stored status, zeros included, adding up to the totals', () => {
    const t = summarizeInvoiceTotals([
      invoice({ status: 'partially_paid', dueDate: '2026-01-01', amountPaid: 200, amountDue: 800 }),
      invoice({ status: 'overdue', dueDate: '2026-01-01' }),
      invoice({ status: 'draft' }),
    ], opts);

    expect(t.byStatus.map((r) => r.status)).toEqual([
      'draft', 'issued', 'partially_paid', 'paid', 'overdue', 'cancelled', 'written_off',
    ]);
    expect(t.byStatus.find((r) => r.status === 'partially_paid')).toEqual({
      status: 'partially_paid', count: 1, billed: 1000, collected: 200, owed: 800,
    });
    expect(t.byStatus.find((r) => r.status === 'overdue')!.count).toBe(1);
    expect(t.byStatus.find((r) => r.status === 'written_off')).toEqual({
      status: 'written_off', count: 0, billed: 0, collected: 0, owed: 0,
    });
    expect(t.byStatus.reduce((n, r) => n + r.count, 0)).toBe(t.count);
  });

  it('late: open invoices due before the school today, as the aging report counts them', () => {
    const t = summarizeInvoiceTotals([
      invoice({ status: 'issued', dueDate: '2026-05-19' }),
      invoice({ status: 'partially_paid', dueDate: '2026-04-01', amountPaid: 100, amountDue: 900 }),
      invoice({ status: 'overdue', dueDate: '2026-03-01' }),
      invoice({ status: 'issued', dueDate: '2026-05-20' }),
      invoice({ status: 'paid', dueDate: '2026-01-01', amountPaid: 1000, amountDue: 0 }),
      invoice({ status: 'draft', dueDate: '2026-01-01' }),
    ], opts);

    expect(t.late).toEqual({ count: 3, billed: 3000, collected: 100, owed: 2900 });
  });

  it('byMonth by due or issue month, with the month bounds', () => {
    const rows = [
      invoice({ dueDate: '2026-05-31', issuedDate: '2026-04-30' }),
      invoice({ dueDate: '2026-06-01', issuedDate: '2026-04-01' }),
    ];
    expect(summarizeInvoiceTotals(rows, opts).byMonth).toEqual([
      { month: '2026-05', startDate: '2026-05-01', endDate: '2026-05-31', count: 1, billed: 1000, collected: 0, owed: 1000 },
      { month: '2026-06', startDate: '2026-06-01', endDate: '2026-06-30', count: 1, billed: 1000, collected: 0, owed: 1000 },
    ]);
    expect(summarizeInvoiceTotals(rows, { ...opts, monthBy: 'issued' }).byMonth).toEqual([
      { month: '2026-04', startDate: '2026-04-01', endDate: '2026-04-30', count: 2, billed: 2000, collected: 0, owed: 2000 },
    ]);
  });

  it('byMonth in Bikram Sambat: the last day of Chaitra 2082 and the first of Baishakh 2083 fall in different months', () => {
    const t = summarizeInvoiceTotals([
      invoice({ dueDate: '2026-04-13' }),
      invoice({ dueDate: '2026-04-14' }),
      invoice({ dueDate: '2026-05-14', grandTotal: 500, amountDue: 500 }),
    ], { ...opts, calendarSystem: 'bikram_sambat' });

    expect(t.byMonth).toEqual([
      { month: '2082-12', startDate: '2026-03-15', endDate: '2026-04-13', count: 1, billed: 1000, collected: 0, owed: 1000 },
      { month: '2083-01', startDate: '2026-04-14', endDate: '2026-05-14', count: 2, billed: 1500, collected: 0, owed: 1500 },
    ]);
  });

  it('byPeriod: non-cancelled invoices by period key and grade, drafts counted among them', () => {
    const t = summarizeInvoiceTotals([
      invoice({ billingPeriod: 'Shrawan 2083', gradeLevel: '4', studentId: 'stu-1', status: 'issued' }),
      invoice({ billingPeriod: 'shrawan  2083', gradeLevel: '4', studentId: 'stu-1', status: 'draft' }),
      invoice({ billingPeriod: 'Shrawan 2083', gradeLevel: '4', studentId: 'stu-2', status: 'draft' }),
      invoice({ billingPeriod: 'Shrawan 2083', gradeLevel: '4', studentId: 'stu-3', status: 'cancelled' }),
      invoice({ billingPeriod: 'Shrawan 2083', gradeLevel: '5', studentId: 'stu-4', status: 'paid' }),
      invoice({ billingPeriod: 'Bhadra 2083', studentId: 'stu-5' }),
      invoice({ studentId: 'stu-6' }),
    ], opts);

    expect(t.byPeriod).toEqual([
      { billingPeriodKey: 'bhadra 2083', invoices: 1, students: 1, drafts: 0 },
      { billingPeriodKey: 'shrawan 2083', gradeLevel: '4', invoices: 3, students: 2, drafts: 2 },
      { billingPeriodKey: 'shrawan 2083', gradeLevel: '5', invoices: 1, students: 1, drafts: 0 },
    ]);
  });
});

describe('calendarMonthOf', () => {
  it('Gregorian months, leap February included', () => {
    expect(calendarMonthOf('2028-02-10', 'gregorian')).toEqual({ month: '2028-02', startDate: '2028-02-01', endDate: '2028-02-29' });
  });

  it('leaves out what the calendar cannot place', () => {
    expect(calendarMonthOf(undefined, 'gregorian')).toBeUndefined();
    expect(calendarMonthOf('not-a-date', 'bikram_sambat')).toBeUndefined();
    expect(calendarMonthOf('1900-01-01', 'bikram_sambat')).toBeUndefined();
  });
});
