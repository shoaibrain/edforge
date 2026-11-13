/**
 * voidPayment — one transaction for every payment.
 *
 * A single-invoice void used to be four separate writes: the payment's status,
 * the invoice, the ledger, and (in a try/catch that only logged) the
 * opening-balance counter. A failure after the first left a cancelled payment
 * whose money was still applied. Every void now goes through the transaction
 * family payments already used, and the counter moves inside it.
 *
 * The ledger and invoice items are built by the REAL builders, not tagged
 * fakes, and the rows they produce are checked by the balance reconciliation:
 * a void must leave books the independent tool agrees with.
 */

import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { transactConditionProblems } from './dynamo-condition.spec-helper';
import {
  reconcile,
  type AccountRow,
  type InvoiceRow,
  type LedgerRow,
} from '../../../../../../scripts/operations/finance-balance-reconciliation';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const STUDENT = 'student-1';
const SIBLING = 'student-2';
const PAYMENT_ID = 'pay-1';
const TABLE = 'edforge-finance-test';

const ctx = { tenantId: TENANT, userId: 'user-1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL } as any;

function payment(over: Partial<PaymentEntity>): PaymentEntity {
  return {
    tenantId: TENANT,
    entityKey: `PAYMENT#${SCHOOL}#${PAYMENT_ID}`,
    entityType: 'PAYMENT',
    paymentId: PAYMENT_ID,
    invoiceId: 'inv-1',
    studentAccountId: `acct-${STUDENT}`,
    schoolId: SCHOOL,
    studentId: STUDENT,
    amount: 0,
    currency: 'NPR',
    gateway: 'cash',
    status: 'completed',
    receiptNumber: 'RCP-0001',
    metadata: {},
    refunds: [],
    version: 3,
    ...over,
  } as PaymentEntity;
}

/** An invoice of `grandTotal` on which `amountPaid` has been paid. */
function invoice(invoiceId: string, studentId: string, grandTotal: number, amountPaid: number): InvoiceEntity {
  const amountDue = grandTotal - amountPaid;
  return {
    tenantId: TENANT,
    entityKey: `INVOICE#${SCHOOL}#${invoiceId}`,
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber: invoiceId.toUpperCase(),
    studentId,
    schoolId: SCHOOL,
    grandTotal,
    amountPaid,
    amountDue,
    dueDate: '2026-08-15',
    status: amountDue === 0 ? 'paid' : 'partially_paid',
    version: 2,
  } as InvoiceEntity;
}

function account(studentId: string, over: Partial<BillingAccountEntity>): BillingAccountEntity {
  return {
    tenantId: TENANT,
    entityKey: `BILLING_ACCOUNT#${SCHOOL}#${studentId}`,
    entityType: 'BILLING_ACCOUNT',
    accountId: `acct-${studentId}`,
    schoolId: SCHOOL,
    studentId,
    balance: 0,
    totalPaid: 0,
    lastPaymentDate: null,
    version: 7,
    ...over,
  } as BillingAccountEntity;
}

function build(rows: Array<{ entityKey: string }>) {
  const byKey = new Map(rows.map(r => [r.entityKey, r]));
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => byKey.get(key) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      keys.map(k => byKey.get(k.entityKey)).filter(Boolean),
    ),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(),
    getTableName: jest.fn().mockReturnValue(TABLE),
  };
  const realInvoices = Object.assign(Object.create(InvoicesService.prototype), { dynamoDBClient });
  const realAccounts = Object.assign(Object.create(StudentAccountsService.prototype), {
    dynamoDBClient,
    identityClient: { getTenantTimezone: jest.fn().mockResolvedValue(null) },
  });
  const invoicesService: any = {
    buildReversePaymentTransactItem: (...a: any[]) => realInvoices.buildReversePaymentTransactItem(...a),
  };
  const studentAccountsService: any = {
    buildCompositeLedgerTransactItems: (...a: any[]) => realAccounts.buildCompositeLedgerTransactItems(...a),
    recordLedgerEntry: jest.fn(),
    decrementOpeningBalanceSettled: jest.fn(),
  };
  const service = new PaymentsService(
    dynamoDBClient,
    {} as any,
    { nextReceiptNumber: jest.fn() } as any,
    invoicesService,
    studentAccountsService,
    {} as any,
    {} as any,
    {} as any,
    { optimize: jest.fn(async (u: any) => u) } as any,
  );
  return { service, dynamoDBClient, invoicesService, studentAccountsService };
}

type Item = { Update?: any; Put?: any };
/** The void's transaction. Its conditions must be ones DynamoDB accepts. */
const itemsOf = (h: ReturnType<typeof build>): Item[] => {
  const items: Item[] = h.dynamoDBClient.transactWrite.mock.calls[0][1];
  expect(transactConditionProblems(items)).toEqual([]);
  return items;
};
const updateFor = (items: Item[], entityKey: string) => items.find(i => i.Update?.Key.entityKey === entityKey)!.Update;
const ledgerPuts = (items: Item[]) => items.filter(i => i.Put?.Item.entityType === 'LEDGER_ENTRY').map(i => i.Put.Item);

/** The rows as they stand once the void's transaction has been applied. */
function booksAfter(
  items: Item[],
  before: { accounts: BillingAccountEntity[]; invoices: InvoiceEntity[]; ledger: LedgerRow[] },
) {
  const accounts: AccountRow[] = before.accounts.map(a => {
    const u = updateFor(items, a.entityKey);
    const values = u.ExpressionAttributeValues;
    return {
      tenantId: TENANT,
      accountId: a.accountId,
      schoolId: SCHOOL,
      studentId: a.studentId,
      balance: values[':newBalance'],
      openingBalance: a.openingBalance,
      openingBalanceSettled:
        a.openingBalanceSettled === undefined
          ? undefined
          : a.openingBalanceSettled - (values[':openingReversal'] ?? 0),
    };
  });
  const invoices: InvoiceRow[] = before.invoices.map(inv => {
    const values = updateFor(items, inv.entityKey).ExpressionAttributeValues;
    return {
      tenantId: TENANT,
      invoiceId: inv.invoiceId,
      schoolId: SCHOOL,
      studentId: inv.studentId,
      status: values[':newStatus'],
      grandTotal: inv.grandTotal,
      amountPaid: values[':amountPaid'],
      amountDue: values[':amountDue'],
    };
  });
  const ledger: LedgerRow[] = [
    ...before.ledger,
    ...ledgerPuts(items).map(e => ({
      tenantId: TENANT,
      studentAccountId: e.studentAccountId,
      entryType: e.entryType,
      referenceId: e.referenceId,
      debit: e.debit,
      credit: e.credit,
    })),
  ];
  return { accounts, invoices, ledger };
}

const entry = (accountId: string, entryType: string, debit: number, credit: number, referenceId: string): LedgerRow => ({
  tenantId: TENANT,
  studentAccountId: accountId,
  entryType,
  referenceId,
  debit,
  credit,
  ...(entryType === 'opening_balance' ? { effectiveDate: '2026-04-12' } : {}),
});

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('voidPayment — a plain single-invoice payment', () => {
  // Invoice 4,100 fully paid; the account owes nothing.
  const setup = () => {
    const inv = invoice('inv-1', STUDENT, 4100, 4100);
    const acct = account(STUDENT, { balance: 0, totalPaid: 4100 });
    const ledger = [entry(acct.accountId, 'invoice', 4100, 0, 'inv-1'), entry(acct.accountId, 'payment', 0, 4100, PAYMENT_ID)];
    return { inv, acct, ledger };
  };

  it('is one transaction, with no write outside it', async () => {
    const { inv, acct } = setup();
    // Written before `applications` existed: paid one invoice in full.
    const h = build([payment({ amount: 4100 }), inv, acct]);

    const dto = await h.service.voidPayment(SCHOOL, PAYMENT_ID, 'bounced cheque', ctx);

    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    expect(h.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(h.studentAccountsService.recordLedgerEntry).not.toHaveBeenCalled();
    expect(h.studentAccountsService.decrementOpeningBalanceSettled).not.toHaveBeenCalled();
    expect(dto.status).toBe('cancelled');

    const items = itemsOf(h);
    // payment + invoice + 1 ledger entry + account
    expect(items).toHaveLength(5);
    expect(items[0].Update.ExpressionAttributeValues[':newStatus']).toBe('cancelled');
    expect(items[0].Update.ConditionExpression).toBe('#v = :currentVersion');
    expect(updateFor(items, acct.entityKey).UpdateExpression).not.toContain('openingBalanceSettled');
  });

  it('restores the invoice and the balance, as a negative credit', async () => {
    const { inv, acct, ledger } = setup();
    const h = build([payment({ amount: 4100 }), inv, acct]);

    await h.service.voidPayment(SCHOOL, PAYMENT_ID, 'bounced cheque', ctx);

    const items = itemsOf(h);
    expect(ledgerPuts(items)).toEqual([
      expect.objectContaining({ entryType: 'adjustment', debit: 0, credit: -4100, referenceId: PAYMENT_ID }),
    ]);
    const acctValues = updateFor(items, acct.entityKey).ExpressionAttributeValues;
    expect(acctValues[':newBalance']).toBe(4100);
    expect(acctValues[':newTotalPaid']).toBe(0);

    const after = booksAfter(items, { accounts: [acct], invoices: [inv], ledger });
    expect(after.invoices[0]).toMatchObject({ status: 'issued', amountPaid: 0, amountDue: 4100 });
    expect(reconcile(after.accounts, after.invoices, after.ledger)).toEqual([]);
  });
});

describe('voidPayment — a payment split between an invoice and the previous balance', () => {
  // Arrears 5,000. Invoice 2,000. One payment of 3,000: 2,000 to the invoice
  // and 1,000 to the arrears, leaving 4,000 of arrears owed.
  const setup = () => {
    const inv = invoice('inv-1', STUDENT, 2000, 2000);
    const acct = account(STUDENT, { balance: 4000, totalPaid: 3000, openingBalance: 5000, openingBalanceSettled: 1000 });
    const ledger = [
      entry(acct.accountId, 'opening_balance', 5000, 0, 'opening'),
      entry(acct.accountId, 'invoice', 2000, 0, 'inv-1'),
      entry(acct.accountId, 'payment', 0, 2000, PAYMENT_ID),
      entry(acct.accountId, 'payment', 0, 1000, PAYMENT_ID),
    ];
    // The leg carries no studentId: this is how such rows are stored today.
    const pay = payment({
      amount: 3000,
      applications: [
        { targetType: 'invoice', invoiceId: 'inv-1', amount: 2000 },
        { targetType: 'opening_balance', amount: 1000 },
      ],
    });
    return { inv, acct, ledger, pay };
  };

  it('returns the previous balance in the SAME account update as the money', async () => {
    const { inv, acct, pay } = setup();
    const h = build([pay, inv, acct]);

    await h.service.voidPayment(SCHOOL, PAYMENT_ID, 'wrong family', ctx);

    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    expect(h.studentAccountsService.decrementOpeningBalanceSettled).not.toHaveBeenCalled();
    const items = itemsOf(h);
    // payment + invoice + 2 ledger entries + account
    expect(items).toHaveLength(6);

    const acctUpdate = updateFor(items, acct.entityKey);
    expect(acctUpdate.UpdateExpression).toContain('openingBalanceSettled = openingBalanceSettled - :openingReversal');
    expect(acctUpdate.ExpressionAttributeValues[':openingReversal']).toBe(1000);
    expect(acctUpdate.ConditionExpression).toBe('#v = :currentVersion AND openingBalanceSettled >= :openingReversal');
  });

  it('reverses the invoice by its own portion only, and leaves books that reconcile', async () => {
    const { inv, acct, ledger, pay } = setup();
    const h = build([pay, inv, acct]);

    await h.service.voidPayment(SCHOOL, PAYMENT_ID, 'wrong family', ctx);

    const items = itemsOf(h);
    expect(ledgerPuts(items).map(e => e.credit)).toEqual([-2000, -1000]);
    const after = booksAfter(items, { accounts: [acct], invoices: [inv], ledger });
    expect(after.invoices[0]).toMatchObject({ amountPaid: 0, amountDue: 2000, status: 'issued' });
    expect(after.accounts[0]).toMatchObject({ balance: 7000, openingBalanceSettled: 0 });
    expect(reconcile(after.accounts, after.invoices, after.ledger)).toEqual([]);
  });

  it('changes nothing when the transaction is refused', async () => {
    const { inv, acct, pay } = setup();
    const h = build([pay, inv, acct]);
    h.dynamoDBClient.transactWrite.mockRejectedValue(
      Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      }),
    );

    await expect(h.service.voidPayment(SCHOOL, PAYMENT_ID, 'x', ctx)).rejects.toMatchObject({
      response: { code: 'CONCURRENT_UPDATE' },
    });
    await expect(h.service.voidPayment(SCHOOL, PAYMENT_ID, 'x', ctx)).rejects.toBeInstanceOf(ConflictException);
    expect(h.dynamoDBClient.updateItem).not.toHaveBeenCalled();
  });
});

describe('voidPayment — payments that settle a previous balance without that invoice', () => {
  it('reverses a previous-balance-only payment, which has no invoice at all', async () => {
    const acct = account(STUDENT, { balance: 4000, totalPaid: 1000, openingBalance: 5000, openingBalanceSettled: 1000 });
    const ledger = [entry(acct.accountId, 'opening_balance', 5000, 0, 'opening'), entry(acct.accountId, 'payment', 0, 1000, PAYMENT_ID)];
    const pay = payment({
      invoiceId: null,
      amount: 1000,
      applications: [{ targetType: 'opening_balance', amount: 1000, studentId: STUDENT }],
    });
    const h = build([pay, acct]);

    await h.service.voidPayment(SCHOOL, PAYMENT_ID, 'duplicate entry', ctx);

    const items = itemsOf(h);
    // payment + 1 ledger entry + account; no invoice item
    expect(items).toHaveLength(4);
    expect(h.dynamoDBClient.batchGetItems).not.toHaveBeenCalled();
    const after = booksAfter(items, { accounts: [acct], invoices: [], ledger });
    expect(after.accounts[0]).toMatchObject({ balance: 5000, openingBalanceSettled: 0 });
    expect(reconcile(after.accounts, after.invoices, after.ledger)).toEqual([]);
  });

  it('returns each sibling’s previous balance to that sibling’s own account', async () => {
    const invA = invoice('inv-a', STUDENT, 1000, 1000);
    const acct1 = account(STUDENT, { balance: 0, totalPaid: 1500, openingBalance: 500, openingBalanceSettled: 500 });
    const acct2 = account(SIBLING, { balance: 0, totalPaid: 700, openingBalance: 700, openingBalanceSettled: 700 });
    const pay = payment({
      invoiceId: null,
      studentId: null,
      studentAccountId: null,
      amount: 2200,
      applications: [
        { targetType: 'invoice', invoiceId: 'inv-a', amount: 1000 },
        { targetType: 'opening_balance', amount: 500, studentId: STUDENT },
        { targetType: 'opening_balance', amount: 700, studentId: SIBLING },
      ],
    });
    const h = build([pay, invA, acct1, acct2]);

    await h.service.voidPayment(SCHOOL, PAYMENT_ID, 'x', ctx);

    const items = itemsOf(h);
    expect(updateFor(items, acct1.entityKey).ExpressionAttributeValues).toMatchObject({ ':openingReversal': 500, ':newBalance': 1500 });
    expect(updateFor(items, acct2.entityKey).ExpressionAttributeValues).toMatchObject({ ':openingReversal': 700, ':newBalance': 700 });
  });

  it('refuses, before writing, a leg that does not say whose balance it settled', async () => {
    const pay = payment({
      invoiceId: null,
      studentId: null,
      amount: 1000,
      applications: [{ targetType: 'opening_balance', amount: 1000 }],
    });
    const h = build([pay]);

    await expect(h.service.voidPayment(SCHOOL, PAYMENT_ID, 'x', ctx)).rejects.toBeInstanceOf(ConflictException);
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses, before writing, a payment that records nothing it was applied to', async () => {
    const h = build([payment({ invoiceId: null, amount: 1000 })]);

    await expect(h.service.voidPayment(SCHOOL, PAYMENT_ID, 'x', ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });
});
