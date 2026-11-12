/**
 * `assertBooks()` — the student-account invariants, checked from raw rows.
 *
 * Independent of the code under test: it reads the table and adds up in
 * integer paisa. Call it after every step of a multi-step finance test.
 *
 *   LEDGER_VS_BALANCE     Σ(ledger debit − credit) = account.balance
 *   DOCUMENTS_VS_BALANCE  Σ amountDue(live posted invoices) + opening remaining = account.balance
 *   OPENING_COUNTER       0 ≤ openingBalanceSettled ≤ openingBalance
 *   TOTAL_PAID            account.totalPaid = Σ ledger credit
 *
 * "Live posted" means issued, partially_paid or overdue: a draft has posted
 * nothing, and paid / cancelled / written_off invoices owe nothing.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

export type BooksInvariant = 'LEDGER_VS_BALANCE' | 'DOCUMENTS_VS_BALANCE' | 'OPENING_COUNTER' | 'TOTAL_PAID';

export interface BooksRows {
  account: {
    balance: number;
    totalPaid: number;
    openingBalance?: number;
    openingBalanceSettled?: number;
  };
  ledger: ReadonlyArray<{ debit: number; credit: number }>;
  invoices: ReadonlyArray<{ status: string; amountDue: number }>;
}

export interface BooksViolation {
  invariant: BooksInvariant;
  /** Paisa. */
  expected: number;
  /** Paisa. */
  actual: number;
  detail: string;
}

/** Everything in integer paisa. */
export interface BooksFigures {
  balance: number;
  totalPaid: number;
  ledgerSum: number;
  creditSum: number;
  openInvoices: number;
  opening: number;
  settled: number;
  openingRemaining: number;
}

const LIVE_POSTED = new Set(['issued', 'partially_paid', 'overdue']);

/** Rupees to paisa without the float error of `n * 100`. */
export function paisa(rupees: number): number {
  const scaled = Math.round(Number((Math.abs(rupees) * 100).toPrecision(12)));
  return rupees < 0 ? -scaled : scaled;
}

export function booksFigures(rows: BooksRows): BooksFigures {
  const opening = paisa(rows.account.openingBalance ?? 0);
  const settled = paisa(rows.account.openingBalanceSettled ?? 0);
  return {
    balance: paisa(rows.account.balance),
    totalPaid: paisa(rows.account.totalPaid ?? 0),
    ledgerSum: rows.ledger.reduce((s, e) => s + paisa(e.debit) - paisa(e.credit), 0),
    creditSum: rows.ledger.reduce((s, e) => s + paisa(e.credit), 0),
    openInvoices: rows.invoices
      .filter((i) => LIVE_POSTED.has(i.status))
      .reduce((s, i) => s + paisa(i.amountDue), 0),
    opening,
    settled,
    openingRemaining: opening - settled,
  };
}

export function checkBooks(rows: BooksRows): BooksViolation[] {
  const f = booksFigures(rows);
  const out: BooksViolation[] = [];
  if (f.ledgerSum !== f.balance) {
    out.push({
      invariant: 'LEDGER_VS_BALANCE',
      expected: f.ledgerSum,
      actual: f.balance,
      detail: `Σ ledger (debit − credit) is ${f.ledgerSum / 100}; account.balance is ${f.balance / 100}`,
    });
  }
  const documents = f.openInvoices + f.openingRemaining;
  if (documents !== f.balance) {
    out.push({
      invariant: 'DOCUMENTS_VS_BALANCE',
      expected: documents,
      actual: f.balance,
      detail:
        `open invoices ${f.openInvoices / 100} + opening remaining ${f.openingRemaining / 100} ` +
        `= ${documents / 100}; account.balance is ${f.balance / 100}`,
    });
  }
  if (f.settled < 0 || f.settled > f.opening) {
    out.push({
      invariant: 'OPENING_COUNTER',
      expected: Math.min(Math.max(f.settled, 0), f.opening),
      actual: f.settled,
      detail: `openingBalanceSettled ${f.settled / 100} is outside 0 … openingBalance ${f.opening / 100}`,
    });
  }
  if (f.creditSum !== f.totalPaid) {
    out.push({
      invariant: 'TOTAL_PAID',
      expected: f.creditSum,
      actual: f.totalPaid,
      detail: `Σ ledger credit is ${f.creditSum / 100}; account.totalPaid is ${f.totalPaid / 100}`,
    });
  }
  return out;
}

export interface BooksLocation {
  doc: DynamoDBDocumentClient;
  table: string;
  tenantId: string;
  schoolId: string;
  studentId: string;
}

async function queryAll(loc: BooksLocation, prefix: string): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = [];
  let key: Record<string, any> | undefined;
  do {
    const res = await loc.doc.send(
      new QueryCommand({
        TableName: loc.table,
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': loc.tenantId, ':p': prefix },
        ExclusiveStartKey: key,
        ConsistentRead: true,
      }),
    );
    out.push(...(res.Items ?? []));
    key = res.LastEvaluatedKey;
  } while (key);
  return out;
}

/** Reads the account, its ledger and the student's invoices at this school. */
export async function readBooks(loc: BooksLocation): Promise<BooksRows> {
  const res = await loc.doc.send(
    new GetCommand({
      TableName: loc.table,
      Key: { tenantId: loc.tenantId, entityKey: `BILLING_ACCOUNT#${loc.schoolId}#${loc.studentId}` },
      ConsistentRead: true,
    }),
  );
  const account = res.Item;
  if (!account) throw new Error(`readBooks: no billing account for student ${loc.studentId}`);
  const ledger = await queryAll(loc, `LEDGER#${account.accountId}#`);
  const invoices = (await queryAll(loc, `INVOICE#${loc.schoolId}#`)).filter((i) => i.studentId === loc.studentId);
  return { account: account as BooksRows['account'], ledger: ledger as unknown as BooksRows['ledger'], invoices: invoices as unknown as BooksRows['invoices'] };
}

/** Throws, naming each broken invariant, unless the student's books hold. */
export async function assertBooks(loc: BooksLocation): Promise<void> {
  const violations = checkBooks(await readBooks(loc));
  if (violations.length > 0) {
    throw new Error(
      `Books do not hold for student ${loc.studentId}:\n` +
        violations.map((v) => `  ${v.invariant}: ${v.detail}`).join('\n'),
    );
  }
}
