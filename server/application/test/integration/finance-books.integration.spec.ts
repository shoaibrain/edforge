/**
 * Unit tests for the books-invariant helper. Pure: no DynamoDB needed, but it
 * lives with the integration suites it serves.
 */
import { booksFigures, checkBooks, paisa, type BooksRows } from './finance-books';

function healthy(): BooksRows {
  // Opening 2,000 with 500 settled; one issued 4,000 invoice part-paid 1,500;
  // one paid 900 invoice; one draft; one cancelled.
  return {
    account: { balance: 4000, totalPaid: 2900, openingBalance: 2000, openingBalanceSettled: 500 },
    ledger: [
      { debit: 2000, credit: 0 },
      { debit: 4000, credit: 0 },
      { debit: 900, credit: 0 },
      { debit: 0, credit: 1500 },
      { debit: 0, credit: 900 },
      { debit: 0, credit: 500 },
    ],
    invoices: [
      { status: 'partially_paid', amountDue: 2500 },
      { status: 'paid', amountDue: 0 },
      { status: 'draft', amountDue: 3000 },
      { status: 'cancelled', amountDue: 0 },
    ],
  };
}

describe('finance books helper', () => {
  it('paisa() avoids float error', () => {
    expect(paisa(1.005)).toBe(101);
    expect(paisa(-0.1)).toBe(-10);
    expect(paisa(0.1 + 0.2)).toBe(30);
  });

  it('a healthy account has no violations', () => {
    expect(checkBooks(healthy())).toEqual([]);
    expect(booksFigures(healthy())).toMatchObject({ balance: 400000, openInvoices: 250000, openingRemaining: 150000 });
  });

  it('LEDGER_VS_BALANCE: the balance moved without a ledger row', () => {
    const rows = healthy();
    rows.account.balance = 4100;
    rows.invoices[0].amountDue = 2600; // keep the documents in step so only one invariant fails
    expect(checkBooks(rows).map((v) => v.invariant)).toEqual(['LEDGER_VS_BALANCE']);
  });

  it('DOCUMENTS_VS_BALANCE: an invoice changed what is owed with no ledger row', () => {
    const rows = healthy();
    rows.invoices[0].amountDue = 1500;
    const [v] = checkBooks(rows);
    expect(v).toMatchObject({ invariant: 'DOCUMENTS_VS_BALANCE', expected: 300000, actual: 400000 });
  });

  it('DOCUMENTS_VS_BALANCE ignores drafts and dead invoices', () => {
    const rows = healthy();
    rows.invoices[2].amountDue = 999_999;
    rows.invoices[3].amountDue = 777;
    expect(checkBooks(rows)).toEqual([]);
  });

  it('OPENING_COUNTER: settled above the opening balance', () => {
    const rows = healthy();
    rows.account.openingBalance = 1000;
    rows.account.openingBalanceSettled = 1500;
    expect(checkBooks(rows).map((v) => v.invariant)).toContain('OPENING_COUNTER');
  });

  it('TOTAL_PAID: totalPaid disagrees with the ledger credits', () => {
    const rows = healthy();
    rows.account.totalPaid = 3000;
    expect(checkBooks(rows).map((v) => v.invariant)).toEqual(['TOTAL_PAID']);
  });

  it('treats negative credits (voids, refunds) and negative debits (cancel, write-off) as signed', () => {
    const rows: BooksRows = {
      account: { balance: 0, totalPaid: 0 },
      ledger: [
        { debit: 900, credit: 0 },
        { debit: 0, credit: 100 },
        { debit: 0, credit: -100 },
        { debit: -900, credit: 0 },
      ],
      invoices: [{ status: 'cancelled', amountDue: 0 }],
    };
    expect(checkBooks(rows)).toEqual([]);
  });
});
