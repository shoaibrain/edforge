/**
 * #1505 — cheque clearance. A cleared cheque only records the bank's answer; a
 * bounced one is reversed through the void path in ONE transaction, and the
 * books it leaves are checked by the independent balance reconciliation after
 * every step (record, clear, bounce). Settled cheques are never reopened.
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
} from '../../../../../lib/finance-reconciliation/reconcile';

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

const cheque = (over: Partial<PaymentEntity> = {}) =>
  payment({ amount: 4100, gateway: 'cheque', clearance: 'pending', ...over });

const setup = () => {
  const inv = invoice('inv-1', STUDENT, 4100, 4100);
  const acct = account(STUDENT, { balance: 0, totalPaid: 4100 });
  const ledger = [entry(acct.accountId, 'invoice', 4100, 0, 'inv-1'), entry(acct.accountId, 'payment', 0, 4100, PAYMENT_ID)];
  return { inv, acct, ledger };
};

describe('setChequeClearance — cleared', () => {
  it('marks the cheque cleared with who and when, and moves no money', async () => {
    const { inv, acct } = setup();
    const h = build([cheque(), inv, acct]);
    h.dynamoDBClient.updateItemWithAudit = jest.fn().mockResolvedValue(undefined);

    const dto = await h.service.setChequeClearance(SCHOOL, PAYMENT_ID, { outcome: 'cleared' }, ctx);

    expect(dto).toMatchObject({ clearance: 'cleared', clearanceBy: 'user-1', status: 'completed' });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    const [, , key, expr, values, condition] = h.dynamoDBClient.updateItemWithAudit.mock.calls[0];
    expect(key).toBe(`PAYMENT#${SCHOOL}#${PAYMENT_ID}`);
    expect(expr).not.toContain('status');
    expect(values[':cleared']).toBe('cleared');
    expect(condition).toBe('#v = :currentVersion');
    expect(h.dynamoDBClient.updateItemWithAudit.mock.calls[0][7].Put.Item).toMatchObject({ action: 'payment.cheque_cleared' });
  });

  it('clears a cheque recorded before clearance existed', async () => {
    const { inv, acct } = setup();
    const h = build([cheque({ clearance: undefined }), inv, acct]);
    h.dynamoDBClient.updateItemWithAudit = jest.fn().mockResolvedValue(undefined);
    await expect(h.service.setChequeClearance(SCHOOL, PAYMENT_ID, { outcome: 'cleared' }, ctx)).resolves.toMatchObject({ clearance: 'cleared' });
  });
});

describe('setChequeClearance — bounced', () => {
  it('reverses the payment in one transaction and leaves books that reconcile', async () => {
    const { inv, acct, ledger } = setup();
    const h = build([cheque(), inv, acct]);

    const dto = await h.service.setChequeClearance(SCHOOL, PAYMENT_ID, { outcome: 'bounced', reason: 'Insufficient funds' }, ctx);

    expect(dto).toMatchObject({ status: 'cancelled', clearance: 'bounced', bounceReason: 'Insufficient funds', clearanceBy: 'user-1' });
    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    const items = itemsOf(h);
    const pay = items[0].Update;
    expect(pay.ExpressionAttributeValues).toMatchObject({ ':newStatus': 'cancelled', ':bounced': 'bounced', ':by': 'user-1', ':reason': 'Insufficient funds' });
    expect(pay.UpdateExpression).toContain('clearance = :bounced');
    expect(pay.ConditionExpression).toBe('#v = :currentVersion');
    expect(items.some(i => i.Put?.Item.action === 'payment.cheque_bounced')).toBe(true);

    const after = booksAfter(items, { accounts: [acct], invoices: [inv], ledger });
    expect(after.invoices[0]).toMatchObject({ status: 'issued', amountPaid: 0, amountDue: 4100 });
    expect(updateFor(items, acct.entityKey).ExpressionAttributeValues[':newBalance']).toBe(4100);
    expect(reconcile(after.accounts, after.invoices, after.ledger)).toEqual([]);
  });

  it('a plain void leaves the clearance fields alone', async () => {
    const { inv, acct } = setup();
    const h = build([cheque(), inv, acct]);
    await h.service.voidPayment(SCHOOL, PAYMENT_ID, 'entered twice', ctx);
    const pay = itemsOf(h)[0].Update;
    expect(pay.UpdateExpression).not.toContain('clearance');
  });
});

describe('setChequeClearance — refusals write nothing', () => {
  const settled = async (over: Partial<PaymentEntity>, dto: any, code: string) => {
    const { inv, acct } = setup();
    const h = build([cheque(over), inv, acct]);
    h.dynamoDBClient.updateItemWithAudit = jest.fn();
    const err: any = await h.service.setChequeClearance(SCHOOL, PAYMENT_ID, dto, ctx).catch(e => e);
    expect(err.getResponse().code).toBe(code);
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    expect(h.dynamoDBClient.updateItemWithAudit).not.toHaveBeenCalled();
    return err;
  };

  it('refuses a payment that is not a cheque', async () => {
    expect(await settled({ gateway: 'cash' }, { outcome: 'cleared' }, 'PAYMENT_NOT_A_CHEQUE')).toBeInstanceOf(BadRequestException);
  });
  it('refuses a cheque already cleared', async () => {
    expect(await settled({ clearance: 'cleared' }, { outcome: 'bounced', reason: 'x' }, 'CHEQUE_ALREADY_SETTLED')).toBeInstanceOf(ConflictException);
  });
  it('refuses a cheque already bounced, so a bounce is never reversed twice', async () => {
    await settled({ clearance: 'bounced', status: 'cancelled' }, { outcome: 'bounced', reason: 'x' }, 'CHEQUE_ALREADY_SETTLED');
  });
  it('refuses a cheque whose payment is not completed', async () => {
    await settled({ status: 'cancelled' }, { outcome: 'cleared' }, 'PAYMENT_VOID_NOT_COMPLETED');
  });
  it('404s an unknown payment', async () => {
    const h = build([]);
    await expect(h.service.setChequeClearance(SCHOOL, 'nope', { outcome: 'cleared' }, ctx)).rejects.toMatchObject({ response: { code: 'PAYMENT_NOT_FOUND' } });
  });
});
