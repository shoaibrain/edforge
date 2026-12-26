/**
 * recordManualPayment — paying a previous (opening) balance through
 * `applications[]`, beside invoices or on its own.
 *
 * The invoice and ledger items are built by the REAL builders. Each
 * transaction is applied to an in-memory copy of the rows, so a test can
 * record a payment, void it, and ask the balance reconciliation whether the
 * books still agree. That last step is the point: the independent tool must
 * accept what these paths write.
 */

import { Logger } from '@nestjs/common';
import { paymentResponseSchema } from '@aibrains/shared-types';
import { PaymentsService } from './payments.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { transactConditionProblems } from './dynamo-condition.spec-helper';
import {
  reconcile,
  type LedgerRow,
} from '../../../../../lib/finance-reconciliation/reconcile';

const TENANT = 'tenant-1';
const SCHOOL = '44444444-4444-4444-8444-444444444444';
const ELDER = '11111111-1111-4111-8111-111111111111';
const YOUNGER = '22222222-2222-4222-8222-222222222222';
const PRIOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KARTIK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const YOUNGER_INVOICE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const KEY = '55555555-eeee-4eee-8eee-555555555555';
/** Account ids are uuids of their own, as in the table. */
const accountIdOf = (studentId: string) => studentId.replace(/^.{8}/, 'acc00000');
const TABLE = 'edforge-finance-test';

const ctx = { tenantId: TENANT, userId: 'user-1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL } as any;

function invoice(invoiceId: string, studentId: string, grandTotal: number, dueDate: string): InvoiceEntity {
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.invoice(SCHOOL, invoiceId),
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber: `INV-${invoiceId.slice(0, 4).toUpperCase()}`,
    studentAccountId: accountIdOf(studentId),
    studentId,
    studentName: `Student ${studentId.slice(0, 1)}`,
    schoolId: SCHOOL,
    gradeLevel: '9',
    gradeLevelResolutionStatus: 'resolved',
    grandTotal,
    amountPaid: 0,
    amountDue: grandTotal,
    currency: 'NPR',
    dueDate,
    status: 'issued',
    version: 1,
  } as InvoiceEntity;
}

function account(studentId: string, openingBalance: number, invoiced: number): BillingAccountEntity {
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.billingAccount(SCHOOL, studentId),
    entityType: 'BILLING_ACCOUNT',
    accountId: accountIdOf(studentId),
    schoolId: SCHOOL,
    studentId,
    studentName: `Student ${studentId.slice(0, 1)}`,
    balance: openingBalance + invoiced,
    totalPaid: 0,
    lastPaymentDate: null,
    ...(openingBalance > 0
      ? { openingBalance, openingBalanceSettled: 0, openingBalanceAsOf: '2026-04-14' }
      : {}),
    version: 1,
  } as BillingAccountEntity;
}

const debit = (accountId: string, entryType: string, amount: number, referenceId: string): LedgerRow => ({
  tenantId: TENANT,
  studentAccountId: accountId,
  entryType,
  referenceId,
  debit: amount,
  credit: 0,
  ...(entryType === 'opening_balance' ? { effectiveDate: '2026-04-12' } : {}),
});

type Item = { Update?: any; Put?: any };

/**
 * The principal's family. The elder child owes 22,550 from before, an unpaid
 * prior invoice of 4,100 and Kartik's 4,100. The younger owes 3,000 from
 * before and one invoice of 2,500.
 */
function family() {
  const rows = new Map<string, any>();
  const ledger: LedgerRow[] = [];
  const put = (row: { entityKey: string }) => rows.set(row.entityKey, row);

  put(invoice(PRIOR, ELDER, 4100, '2026-09-15'));
  put(invoice(KARTIK, ELDER, 4100, '2026-10-15'));
  put(invoice(YOUNGER_INVOICE, YOUNGER, 2500, '2026-10-15'));
  put(account(ELDER, 22550, 8200));
  put(account(YOUNGER, 3000, 2500));
  ledger.push(
    debit(accountIdOf(ELDER), 'opening_balance', 22550, 'opening'),
    debit(accountIdOf(ELDER), 'invoice', 4100, PRIOR),
    debit(accountIdOf(ELDER), 'invoice', 4100, KARTIK),
    debit(accountIdOf(YOUNGER), 'opening_balance', 3000, 'opening'),
    debit(accountIdOf(YOUNGER), 'invoice', 2500, YOUNGER_INVOICE),
  );

  const transactions: Item[][] = [];
  /** Applies a committed transaction to the rows, the way DynamoDB would. */
  const apply = (items: Item[]) => {
    // Conditions DynamoDB would reject fail here, not in production.
    expect(transactConditionProblems(items)).toEqual([]);
    transactions.push(items);
    for (const item of items) {
      if (item.Put) {
        if (item.Put.Item.entityType === 'LEDGER_ENTRY') {
          const e = item.Put.Item;
          ledger.push({
            tenantId: TENANT,
            studentAccountId: e.studentAccountId,
            entryType: e.entryType,
            referenceId: e.referenceId,
            debit: e.debit,
            credit: e.credit,
          });
        } else {
          put({ ...item.Put.Item });
        }
        continue;
      }
      const row = rows.get(item.Update.Key.entityKey);
      const v = item.Update.ExpressionAttributeValues;
      if (row.entityType === 'INVOICE') {
        row.amountPaid = v[':amountPaid'];
        if (':amountDue' in v) row.amountDue = v[':amountDue'];
        if (':newStatus' in v) row.status = v[':newStatus'];
      } else if (row.entityType === 'BILLING_ACCOUNT') {
        row.balance = v[':newBalance'];
        row.totalPaid = v[':newTotalPaid'];
        if (':toOpening' in v) row.openingBalanceSettled = (row.openingBalanceSettled ?? 0) + v[':toOpening'];
        if (':openingReversal' in v) row.openingBalanceSettled -= v[':openingReversal'];
      } else {
        row.status = v[':newStatus'];
        if (':refunds' in v) row.refunds = v[':refunds'];
      }
      row.version += 1;
    }
  };

  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      const row = rows.get(key);
      return row ? { ...row } : null;
    }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      keys.map(k => rows.get(k.entityKey)).filter(Boolean).map(r => ({ ...r })),
    ),
    transactWrite: jest.fn(async (_c: unknown, items: Item[]) => apply(items)),
    updateItem: jest.fn(),
    getTableName: jest.fn().mockReturnValue(TABLE),
  };
  const realInvoices = Object.assign(Object.create(InvoicesService.prototype), { dynamoDBClient });
  const realAccounts = Object.assign(Object.create(StudentAccountsService.prototype), {
    dynamoDBClient,
    identityClient: { getTenantTimezone: jest.fn().mockResolvedValue(null) },
  });
  const invoicesService: any = {
    getEntity: jest.fn(async (_s: string, invoiceId: string) => ({ ...rows.get(EntityKeyBuilder.invoice(SCHOOL, invoiceId)) })),
    buildApplyPaymentTransactItem: (...a: any[]) => realInvoices.buildApplyPaymentTransactItem(...a),
    buildReversePaymentTransactItem: (...a: any[]) => realInvoices.buildReversePaymentTransactItem(...a),
  };
  const studentAccountsService: any = {
    buildCompositeLedgerTransactItems: (...a: any[]) => realAccounts.buildCompositeLedgerTransactItems(...a),
  };
  const identityClient: any = {
    getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getStudentInfo: jest.fn().mockResolvedValue({ studentId: ELDER, firstName: 'E', lastName: 'Lder', gradeLevel: '7' }),
  };
  let receipt = 0;
  const service = new PaymentsService(
    dynamoDBClient,
    {
      publishPaymentCompleted: jest.fn().mockResolvedValue(undefined),
      publishPaymentVoided: jest.fn().mockResolvedValue(undefined),
      publishRefundProcessed: jest.fn().mockResolvedValue(undefined),
    } as any,
    { nextReceiptNumber: jest.fn(async () => `RCP-${String(++receipt).padStart(4, '0')}`) } as any,
    invoicesService,
    studentAccountsService,
    {} as any,
    {} as any,
    identityClient,
    { optimize: jest.fn(async (u: any) => u) } as any,
  );

  const get = <T>(key: string): T => rows.get(key);
  const books = () => {
    const all = [...rows.values()];
    return reconcile(
      all.filter(r => r.entityType === 'BILLING_ACCOUNT'),
      all.filter(r => r.entityType === 'INVOICE'),
      ledger,
      [],
      all.filter(r => r.entityType === 'PAYMENT'),
    );
  };
  return {
    service,
    dynamoDBClient,
    identityClient,
    transactions,
    ledger,
    books,
    elder: () => get<BillingAccountEntity>(EntityKeyBuilder.billingAccount(SCHOOL, ELDER)),
    younger: () => get<BillingAccountEntity>(EntityKeyBuilder.billingAccount(SCHOOL, YOUNGER)),
    invoiceRow: (id: string) => get<InvoiceEntity>(EntityKeyBuilder.invoice(SCHOOL, id)),
    /** What `InvoicesService.update` writes when an operator cancels a posted invoice. */
    cancel: (id: string) => {
      const inv = get<InvoiceEntity>(EntityKeyBuilder.invoice(SCHOOL, id));
      const acct = get<BillingAccountEntity>(EntityKeyBuilder.billingAccount(SCHOOL, inv.studentId));
      ledger.push({
        tenantId: TENANT,
        studentAccountId: acct.accountId,
        entryType: 'adjustment',
        referenceId: id,
        debit: -inv.amountDue,
        credit: 0,
      });
      acct.balance -= inv.amountDue;
      inv.amountDue = 0;
      inv.status = 'cancelled';
    },
    paymentRow: (id: string) => get<PaymentEntity>(EntityKeyBuilder.payment(SCHOOL, id)),
  };
}

const opening = (studentId: string, amount: number) => ({ targetType: 'opening_balance' as const, studentId, amount });
const request = (applications: Array<{ amount: number; invoiceId?: string; studentId?: string; targetType?: string }>, over: Record<string, unknown> = {}): any => ({
  gateway: 'cash',
  amount: applications.reduce((s, a) => s + a.amount, 0),
  idempotencyKey: KEY,
  applications,
  ...over,
});
const accountUpdate = (items: Item[], studentId: string) =>
  items.find(i => i.Update?.Key.entityKey === EntityKeyBuilder.billingAccount(SCHOOL, studentId))!.Update;
const kinds = (items: Item[]) =>
  items.map(i => (i.Put ? i.Put.Item.entityType : `update:${i.Update.Key.entityKey.split('#')[0]}`));

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the principal’s scenario: prior invoice + this month + arrears, one payment', () => {
  const pay = (h: ReturnType<typeof family>) =>
    h.service.recordManualPayment(
      SCHOOL,
      request([{ invoiceId: KARTIK, amount: 4100 }, { invoiceId: PRIOR, amount: 4100 }, opening(ELDER, 22550)]),
      ctx,
    );

  it('is one transaction: payment, two invoices, three ledger credits, one account update, the key', async () => {
    const h = family();
    await pay(h);

    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    expect(kinds(h.transactions[0])).toEqual([
      'PAYMENT',
      'update:INVOICE',
      'update:INVOICE',
      'LEDGER_ENTRY',
      'LEDGER_ENTRY',
      'LEDGER_ENTRY',
      'update:BILLING_ACCOUNT',
      'FINANCE_AUDIT',
      'PAYMENT_SEND',
      'PAYMENT_IDEMPOTENCY',
    ]);
  });

  it('clears everything the family owes', async () => {
    const h = family();
    const dto = await pay(h);

    expect(h.invoiceRow(PRIOR)).toMatchObject({ status: 'paid', amountPaid: 4100, amountDue: 0 });
    expect(h.invoiceRow(KARTIK)).toMatchObject({ status: 'paid', amountPaid: 4100, amountDue: 0 });
    expect(h.elder()).toMatchObject({ balance: 0, totalPaid: 30750, openingBalanceSettled: 22550 });
    expect(dto.amount).toBe(30750);
    expect(h.books()).toEqual([]);
  });

  it('stores invoices oldest first, then the previous balance naming whose it is', async () => {
    const h = family();
    const dto = await pay(h);

    expect(dto.applications).toEqual([
      { targetType: 'invoice', invoiceId: PRIOR, amount: 4100 },
      { targetType: 'invoice', invoiceId: KARTIK, amount: 4100 },
      { targetType: 'opening_balance', studentId: ELDER, amount: 22550 },
    ]);
    expect(dto).toMatchObject({ invoiceId: null, studentAccountId: null });
    expect(() => paymentResponseSchema.parse(dto)).not.toThrow();
  });

  it('guards the settled counter in the same update that moves the balance', async () => {
    const h = family();
    await pay(h);

    const update = accountUpdate(h.transactions[0], ELDER);
    expect(update.UpdateExpression).toContain(
      'openingBalanceSettled = if_not_exists(openingBalanceSettled, :zero) + :toOpening',
    );
    expect(update.ConditionExpression).toBe(
      '#v = :currentVersion AND openingBalance = :snapshotOpeningBalance'
      + ' AND (attribute_not_exists(openingBalanceSettled) OR openingBalanceSettled <= :maxSettledBefore)',
    );
    expect(update.ExpressionAttributeValues).toMatchObject({
      ':toOpening': 22550,
      ':snapshotOpeningBalance': 22550,
      ':maxSettledBefore': 0,
      ':zero': 0,
    });
  });

  it('void puts all of it back, in one transaction', async () => {
    const h = family();
    const dto = await pay(h);

    await h.service.voidPayment(SCHOOL, dto.id, 'keyed against the wrong family', ctx);

    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(2);
    expect(h.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(h.invoiceRow(PRIOR)).toMatchObject({ amountPaid: 0, amountDue: 4100 });
    expect(h.invoiceRow(KARTIK)).toMatchObject({ amountPaid: 0, amountDue: 4100 });
    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0, openingBalanceSettled: 0 });
    expect(h.paymentRow(dto.id).status).toBe('cancelled');
    expect(h.books()).toEqual([]);
  });
});

describe('a previous balance on its own, with no invoice', () => {
  const pay = (h: ReturnType<typeof family>, amount = 10000) =>
    h.service.recordManualPayment(SCHOOL, request([opening(ELDER, amount)]), ctx);

  it('writes the payment, one ledger credit, the account and the key; no invoice is touched', async () => {
    const h = family();
    await pay(h);

    expect(kinds(h.transactions[0])).toEqual(['PAYMENT', 'LEDGER_ENTRY', 'update:BILLING_ACCOUNT', 'FINANCE_AUDIT', 'PAYMENT_SEND', 'PAYMENT_IDEMPOTENCY']);
    expect(h.elder()).toMatchObject({ balance: 20750, totalPaid: 10000, openingBalanceSettled: 10000 });
    expect(h.invoiceRow(PRIOR)).toMatchObject({ amountPaid: 0, amountDue: 4100 });
    expect(h.books()).toEqual([]);
  });

  it('is the student’s own payment: found by student, with no invoice', async () => {
    const h = family();
    const dto = await pay(h);

    expect(dto).toMatchObject({ invoiceId: null, studentAccountId: accountIdOf(ELDER), currency: 'NPR' });
    expect(h.paymentRow(dto.id).studentId).toBe(ELDER);
    expect(h.paymentRow(dto.id).gsi2pk).toBeDefined();
    expect(() => paymentResponseSchema.parse(dto)).not.toThrow();
  });

  it('takes the student’s grade now, so it lists under that grade', async () => {
    const h = family();
    const dto = await pay(h);

    expect(h.identityClient.getStudentInfo).toHaveBeenCalledWith(ELDER, expect.objectContaining({ schoolId: SCHOOL }));
    expect(h.paymentRow(dto.id)).toMatchObject({ gradeLevel: '7', gradeLevelResolutionStatus: 'resolved' });
    expect(h.paymentRow(dto.id).gsi14pk).toContain('#GRADE#7');
    expect(h.paymentRow(dto.id).gsi14sk).toMatch(/^PAYMENT#/);
  });

  it('records the grade as unresolved when the student cannot be looked up, and still takes the payment', async () => {
    const h = family();
    h.identityClient.getStudentInfo.mockResolvedValue(null);
    const dto = await pay(h);

    expect(h.paymentRow(dto.id)).toMatchObject({ gradeLevelResolutionStatus: 'unresolved' });
    expect(h.paymentRow(dto.id).gradeLevel).toBeUndefined();
    expect(h.paymentRow(dto.id).gsi14pk).toBeUndefined();
  });

  it('does not wait more than 1.5 s for a slow grade lookup: the payment is taken, the grade unresolved', async () => {
    const h = family();
    h.identityClient.getStudentInfo.mockImplementation(() => new Promise(() => {}));
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const pending = pay(h);
      await jest.advanceTimersByTimeAsync(1500);
      const dto = await pending;

      expect(h.paymentRow(dto.id)).toMatchObject({ gradeLevelResolutionStatus: 'unresolved' });
      expect(h.paymentRow(dto.id).gsi14pk).toBeUndefined();
      expect(h.elder()).toMatchObject({ openingBalanceSettled: 10000 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('records the grade as unresolved when the grade lookup throws', async () => {
    const h = family();
    h.identityClient.getStudentInfo.mockRejectedValue(new Error('academics down'));
    const dto = await pay(h);

    expect(h.paymentRow(dto.id)).toMatchObject({ gradeLevelResolutionStatus: 'unresolved' });
  });

  it('takes the currency from the workspace, and refuses a different one', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening(ELDER, 100)], { currency: 'USD' }), ctx),
    ).rejects.toMatchObject({
      response: {
        code: 'PAYMENT_CURRENCY_MISMATCH',
        message: "Payment currency (USD) does not match the school's currency (NPR)",
        params: { paymentCurrency: 'USD', schoolCurrency: 'NPR' },
      },
    });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses an amount below one paisa instead of rounding it to nothing', async () => {
    const h = family();
    await expect(pay(h, 0.004)).rejects.toMatchObject({ response: { code: 'INVALID_PAYMENT_APPLICATIONS' } });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses when no currency can be established, rather than guessing one', async () => {
    const h = family();
    h.identityClient.getTenantCurrency.mockResolvedValue(null);
    await expect(pay(h)).rejects.toMatchObject({ response: { code: 'TENANT_CURRENCY_UNKNOWN' } });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses more than what remains, naming the figure', async () => {
    const h = family();
    await expect(pay(h, 22550.01)).rejects.toMatchObject({
      response: { code: 'PAYMENT_EXCEEDS_ALLOCATABLE', params: { studentId: ELDER, openingRemaining: 22550 } },
    });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('counts earlier payments against what remains', async () => {
    const h = family();
    await pay(h, 20000);
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening(ELDER, 2550.01)], { idempotencyKey: KEY.replace('5', '6') }), ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_EXCEEDS_ALLOCATABLE', params: { openingRemaining: 2550 } } });
  });

  it('refuses a paid date before the previous balance existed', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening(ELDER, 100)], { paidDate: '2026-04-01' }), ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF' } });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses a student with no billing account at this school', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening('99999999-9999-4999-8999-999999999999', 100)]), ctx),
    ).rejects.toMatchObject({ response: { code: 'ACCOUNT_NOT_FOUND' } });
  });

  it('a retry with the same key returns the first payment and writes nothing', async () => {
    const h = family();
    const first = await pay(h);
    const second = await pay(h);

    expect(second.id).toBe(first.id);
    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    expect(h.elder().openingBalanceSettled).toBe(10000);
  });

  it('losing a race is a 409 the operator can retry, with nothing written', async () => {
    const h = family();
    h.dynamoDBClient.transactWrite.mockRejectedValueOnce(
      Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      }),
    );
    await expect(pay(h)).rejects.toMatchObject({
      response: { code: 'CONCURRENT_UPDATE', message: expect.stringContaining(`account_update_${ELDER}=ConditionalCheckFailed`) },
    });
    expect(h.elder().openingBalanceSettled).toBe(0);
  });

  it('void returns the previous balance', async () => {
    const h = family();
    const dto = await pay(h);

    await h.service.voidPayment(SCHOOL, dto.id, 'wrong student', ctx);

    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0, openingBalanceSettled: 0 });
    expect(h.books()).toEqual([]);
  });

  it('cannot be refunded; it is voided instead', async () => {
    const h = family();
    const dto = await pay(h);

    await expect(
      h.service.refund(SCHOOL, dto.id, { amount: 10000, reason: 'parent asked' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED' } });
    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });
});

describe('two siblings’ previous balances in one payment', () => {
  const pay = (h: ReturnType<typeof family>) =>
    h.service.recordManualPayment(SCHOOL, request([opening(YOUNGER, 3000), opening(ELDER, 5000)]), ctx);

  it('updates each account once, each with its own guard', async () => {
    const h = family();
    const dto = await pay(h);

    expect(kinds(h.transactions[0])).toEqual([
      'PAYMENT',
      'LEDGER_ENTRY',
      'update:BILLING_ACCOUNT',
      'LEDGER_ENTRY',
      'update:BILLING_ACCOUNT',
      'FINANCE_AUDIT',
      'FINANCE_AUDIT',
      'PAYMENT_SEND',
      'PAYMENT_IDEMPOTENCY',
    ]);
    expect(accountUpdate(h.transactions[0], YOUNGER).ExpressionAttributeValues[':toOpening']).toBe(3000);
    expect(accountUpdate(h.transactions[0], ELDER).ExpressionAttributeValues[':toOpening']).toBe(5000);
    expect(dto).toMatchObject({ invoiceId: null, studentAccountId: null });
    expect(h.paymentRow(dto.id).studentId).toBeNull();
    expect(() => paymentResponseSchema.parse(dto)).not.toThrow();
    expect(h.books()).toEqual([]);
  });

  it('void returns each sibling’s own amount', async () => {
    const h = family();
    const dto = await pay(h);

    await h.service.voidPayment(SCHOOL, dto.id, 'cheque bounced', ctx);

    expect(h.younger()).toMatchObject({ balance: 5500, openingBalanceSettled: 0 });
    expect(h.elder()).toMatchObject({ balance: 30750, openingBalanceSettled: 0 });
    expect(h.books()).toEqual([]);
  });
});

describe('invoices and previous balances across siblings', () => {
  it('settles each student’s invoice and previous balance on that student’s account', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL,
      request([
        { invoiceId: KARTIK, amount: 4100 },
        { invoiceId: YOUNGER_INVOICE, amount: 2500 },
        opening(YOUNGER, 3000),
        opening(ELDER, 1000),
      ]),
      ctx,
    );

    expect(h.elder()).toMatchObject({ balance: 25650, totalPaid: 5100, openingBalanceSettled: 1000 });
    expect(h.younger()).toMatchObject({ balance: 0, totalPaid: 5500, openingBalanceSettled: 3000 });
    expect(h.books()).toEqual([]);

    await h.service.voidPayment(SCHOOL, dto.id, 'wrong amounts', ctx);
    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0, openingBalanceSettled: 0 });
    expect(h.younger()).toMatchObject({ balance: 5500, totalPaid: 0, openingBalanceSettled: 0 });
    expect(h.books()).toEqual([]);
  });

  it('stays far below the 100-item transaction limit at the largest request', async () => {
    const h = family();
    await h.service.recordManualPayment(
      SCHOOL,
      request([
        { invoiceId: PRIOR, amount: 4100 },
        { invoiceId: KARTIK, amount: 4100 },
        { invoiceId: YOUNGER_INVOICE, amount: 2500 },
        opening(ELDER, 22550),
        opening(YOUNGER, 3000),
      ]),
      ctx,
    );
    // payment + 3 invoices + 5 ledger entries + 2 accounts + 2 audit rows (one per student) + send record + key
    expect(h.transactions[0]).toHaveLength(15);
  });
});

describe('one invoice with a previous balance', () => {
  it('is stored as that invoice’s payment, like a split payment recorded the old way', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL,
      request([{ invoiceId: KARTIK, amount: 4100 }, opening(ELDER, 22550)]),
      ctx,
    );

    expect(dto).toMatchObject({ invoiceId: KARTIK, studentAccountId: accountIdOf(ELDER), gradeLevel: '9' });
    expect(h.paymentRow(dto.id).studentId).toBe(ELDER);
    expect(dto.applications).toEqual([
      { targetType: 'invoice', invoiceId: KARTIK, amount: 4100 },
      { targetType: 'opening_balance', studentId: ELDER, amount: 22550 },
    ]);
    expect(() => paymentResponseSchema.parse(dto)).not.toThrow();
    expect(h.elder()).toMatchObject({ balance: 4100, openingBalanceSettled: 22550 });
    expect(h.books()).toEqual([]);

    await h.service.voidPayment(SCHOOL, dto.id, 'wrong invoice', ctx);
    expect(h.elder()).toMatchObject({ balance: 30750, openingBalanceSettled: 0 });
    expect(h.books()).toEqual([]);
  });

  it('a full refund returns the invoice and the previous balance in one transaction', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL,
      request([{ invoiceId: KARTIK, amount: 4100 }, opening(ELDER, 22550)]),
      ctx,
    );

    const refunded = await h.service.refund(SCHOOL, dto.id, { amount: 26650, reason: 'paid twice' } as any, ctx);

    expect(refunded.status).toBe('refunded');
    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(2);
    expect(h.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(kinds(h.transactions[1])).toEqual([
      'update:PAYMENT',
      'update:INVOICE',
      'LEDGER_ENTRY',
      'LEDGER_ENTRY',
      'update:BILLING_ACCOUNT',
      'FINANCE_AUDIT',
    ]);
    expect(h.invoiceRow(KARTIK)).toMatchObject({ amountPaid: 0, amountDue: 4100 });
    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0, openingBalanceSettled: 0 });
    expect(h.books()).toEqual([]);
  });

  it('a partial refund is refused, with nothing written', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL,
      request([{ invoiceId: KARTIK, amount: 4100 }, opening(ELDER, 22550)]),
      ctx,
    );
    await expect(
      h.service.refund(SCHOOL, dto.id, { amount: 1000, reason: 'part' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_REFUND_SPLIT_PARTIAL_UNSUPPORTED' } });
    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('a split payment recorded the old way (invoiceId, amount above the due) refunds the same way', async () => {
    const h = family();
    // 4,100 to the invoice; the other 1,000 falls to the previous balance.
    const dto = await h.service.recordManualPayment(SCHOOL, { invoiceId: KARTIK, gateway: 'cash', amount: 5100 } as any, ctx);
    expect(h.elder()).toMatchObject({ openingBalanceSettled: 1000 });
    expect(h.books()).toEqual([]);

    await h.service.refund(SCHOOL, dto.id, { amount: 5100, reason: 'paid twice' } as any, ctx);

    expect(h.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0, openingBalanceSettled: 0 });
    expect(h.books()).toEqual([]);
  });

  it('a sibling’s previous balance is not that student’s payment: it stores as a multi-leg payment (#531)', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)]), ctx,
    );

    expect(dto).toMatchObject({ invoiceId: null, studentAccountId: null, amount: 7100 });
    expect(dto.studentId).toBeUndefined();
    expect(h.paymentRow(dto.id)).toMatchObject({ invoiceId: null, studentId: null, applicationInvoiceIds: [KARTIK] });
    expect(dto.applications).toEqual([
      { targetType: 'invoice', invoiceId: KARTIK, amount: 4100 },
      { targetType: 'opening_balance', studentId: YOUNGER, amount: 3000 },
    ]);
    expect(() => paymentResponseSchema.parse(dto)).not.toThrow();
    expect(h.elder()).toMatchObject({ balance: 26650, totalPaid: 4100, openingBalanceSettled: 0 });
    expect(h.younger()).toMatchObject({ balance: 2500, totalPaid: 3000, openingBalanceSettled: 3000 });
    expect(h.invoiceRow(KARTIK)).toMatchObject({ status: 'paid', amountDue: 0 });
    expect(h.books()).toEqual([]);
  });

  it('keeps who paid at the counter as payerName (#1507)', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)], { payerName: 'Sita Rai' }), ctx,
    );
    expect(dto.payerName).toBe('Sita Rai');
    expect(h.paymentRow(dto.id).metadata).toMatchObject({ payerName: 'Sita Rai' });
  });

  it('the list names the staff member who took each payment (#1507)', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)]), ctx,
    );
    h.dynamoDBClient.queryGSI = jest.fn().mockResolvedValue({ items: [h.paymentRow(dto.id)], hasMore: false });
    h.identityClient.getUserDisplayName = jest.fn().mockResolvedValue('Mina Shrestha');
    h.identityClient.getStudentDirectoryBySchool = jest.fn().mockResolvedValue(new Map());

    const page = await h.service.listBySchool(SCHOOL, ctx, {});

    expect(page.items[0].createdByName).toBe('Mina Shrestha');
    expect(h.identityClient.getUserDisplayName).toHaveBeenCalledTimes(1);
  });

  it('writes one ledger payment entry on each student’s own account', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)]), ctx,
    );
    const payments = h.ledger.filter(l => l.entryType === 'payment' && l.referenceId === dto.id);
    expect(payments).toEqual([
      expect.objectContaining({ studentAccountId: accountIdOf(ELDER), credit: 4100 }),
      expect.objectContaining({ studentAccountId: accountIdOf(YOUNGER), credit: 3000 }),
    ]);
  });

  it('its receipt lists each leg with its student and adds up to the amount received', async () => {
    const h = family();
    h.identityClient.getSchoolName = jest.fn().mockResolvedValue('Test School');
    h.identityClient.getUserDisplayName = jest.fn().mockResolvedValue('Counter Staff');
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)]), ctx,
    );

    const { receipt, ownershipStudentIds } = await h.service.getReceiptWithOwnershipTargets(SCHOOL, dto.id, ctx);

    expect(receipt.lineItems.map(l => [l.description, l.amount])).toEqual([
      [expect.stringMatching(/^Invoice .+/), 4100],
      [expect.stringMatching(/^Previous dues — .+/), 3000],
    ]);
    expect(receipt.lineItems.reduce((n, l) => n + l.total, 0)).toBe(receipt.amount);
    expect(receipt.amount).toBe(7100);
    expect([...ownershipStudentIds].sort()).toEqual([ELDER, YOUNGER].sort());
  });

  it('a parent of one child sees only that child’s leg; the other child’s parent sees theirs', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)]), ctx,
    );
    const stored = h.paymentRow(dto.id);
    h.dynamoDBClient.queryGSI = jest.fn().mockResolvedValue({ items: [stored], hasMore: false });
    const as = async (linked: string[], invoiceId: string) => {
      h.identityClient.getLinkedStudentIds = jest.fn().mockResolvedValue(linked);
      const [row] = await h.service.listByInvoice(SCHOOL, invoiceId, ctx, { parentScoped: true });
      return row;
    };

    const elderParent = await as([ELDER], KARTIK);
    expect(elderParent.targets?.map(t => [t.kind, t.studentId, t.amount])).toEqual([['invoice', ELDER, 4100]]);
    expect(elderParent.applications).toBeUndefined();
    expect(elderParent.studentName ?? '').not.toContain('Younger');

    const youngerParent = await as([YOUNGER], KARTIK);
    expect(youngerParent.targets?.map(t => [t.kind, t.studentId, t.amount])).toEqual([['previous_balance', YOUNGER, 3000]]);
    expect(youngerParent.applications).toBeUndefined();
  });

  it('void gives each child their own amount back', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)]), ctx,
    );

    await h.service.voidPayment(SCHOOL, dto.id, 'cheque bounced', ctx);

    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0 });
    expect(h.younger()).toMatchObject({ balance: 5500, totalPaid: 0, openingBalanceSettled: 0 });
    expect(h.invoiceRow(KARTIK)).toMatchObject({ amountDue: 4100 });
    expect(h.books()).toEqual([]);
  });

  it('is refused as a refund, like any payment that settled a previous balance without an invoice of its own', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3000)]), ctx,
    );
    await expect(
      h.service.refund(SCHOOL, dto.id, { amount: 100, reason: 'x' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED' } });
  });

  it('the same student’s own previous balance with their invoice still stores as that student’s payment', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(ELDER, 1000)]), ctx,
    );
    expect(h.paymentRow(dto.id)).toMatchObject({ invoiceId: KARTIK, studentId: ELDER });
  });

  it('a sibling’s previous balance beyond what remains is still refused', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }, opening(YOUNGER, 3001)]), ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_EXCEEDS_ALLOCATABLE' } });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });
});

describe('requests the schema already refuses are refused here too', () => {
  it('entries that do not add up to the payment', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening(ELDER, 500)], { amount: 600 }), ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_EXCEEDS_ALLOCATABLE', params: { amount: 600, allocatable: 500 } } });
  });

  it('entries one paisa short of the payment: every paisa received must go somewhere', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening(ELDER, 999.99)], { amount: 1000 }), ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_EXCEEDS_ALLOCATABLE' } });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('two previous-balance entries for one student', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening(ELDER, 500), opening(ELDER, 500)]), ctx),
    ).rejects.toMatchObject({ response: { code: 'INVALID_PAYMENT_APPLICATIONS' } });
  });

  it('a previous-balance entry without an idempotency key', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([opening(ELDER, 500)], { idempotencyKey: undefined }), ctx),
    ).rejects.toMatchObject({ response: { code: 'INVALID_PAYMENT_APPLICATIONS' } });
  });

  it('a single invoice and nothing else', async () => {
    const h = family();
    await expect(
      h.service.recordManualPayment(SCHOOL, request([{ invoiceId: KARTIK, amount: 4100 }]), ctx),
    ).rejects.toMatchObject({ response: { code: 'INVALID_PAYMENT_APPLICATIONS' } });
  });
});

describe('refund of a plain single-invoice payment', () => {
  const single = (amount: number): any => ({ invoiceId: KARTIK, gateway: 'cash', amount });

  it('a full refund is one transaction and returns the invoice to issued', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(SCHOOL, single(4100), ctx);

    const refunded = await h.service.refund(SCHOOL, dto.id, { amount: 4100, reason: 'paid twice' } as any, ctx);

    expect(refunded.status).toBe('refunded');
    expect(h.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(kinds(h.transactions[1])).toEqual([
      'update:PAYMENT',
      'update:INVOICE',
      'LEDGER_ENTRY',
      'update:BILLING_ACCOUNT',
      'FINANCE_AUDIT',
    ]);
    expect(h.invoiceRow(KARTIK)).toMatchObject({ amountPaid: 0, amountDue: 4100, status: 'issued' });
    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0 });
    expect(h.books()).toEqual([]);
  });

  it('a partial refund returns only that amount, and a second one finishes it', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(SCHOOL, single(4100), ctx);

    const first = await h.service.refund(SCHOOL, dto.id, { amount: 1000, reason: 'overcharged' } as any, ctx);

    expect(first.status).toBe('partially_refunded');
    expect(h.invoiceRow(KARTIK)).toMatchObject({ amountPaid: 3100, amountDue: 1000, status: 'partially_paid' });
    expect(h.elder()).toMatchObject({ balance: 27650, totalPaid: 3100 });
    expect(h.books()).toEqual([]);

    const second = await h.service.refund(SCHOOL, dto.id, { amount: 3100, reason: 'withdrawn' } as any, ctx);

    expect(second.status).toBe('refunded');
    expect(h.invoiceRow(KARTIK)).toMatchObject({ amountPaid: 0, amountDue: 4100, status: 'issued' });
    expect(h.elder()).toMatchObject({ balance: 30750, totalPaid: 0 });
    expect(h.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(h.books()).toEqual([]);
  });

  it('a refund that loses a race writes nothing and can be retried', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(SCHOOL, single(4100), ctx);
    h.dynamoDBClient.transactWrite.mockRejectedValueOnce(
      Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      }),
    );

    await expect(
      h.service.refund(SCHOOL, dto.id, { amount: 4100, reason: 'paid twice' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'CONCURRENT_UPDATE' } });
    expect(h.paymentRow(dto.id).status).toBe('completed');
    expect(h.invoiceRow(KARTIK)).toMatchObject({ amountPaid: 4100, status: 'paid' });

    await h.service.refund(SCHOOL, dto.id, { amount: 4100, reason: 'paid twice' } as any, ctx);
    expect(h.books()).toEqual([]);
  });
});

describe('reversing a payment on an invoice that was cancelled afterwards', () => {
  const partPaidThenCancelled = async (h: ReturnType<typeof family>) => {
    const dto = await h.service.recordManualPayment(SCHOOL, { invoiceId: KARTIK, gateway: 'cheque', amount: 1000 } as any, ctx);
    h.cancel(KARTIK);
    expect(h.elder()).toMatchObject({ balance: 26650, totalPaid: 1000 });
    expect(h.books()).toEqual([]);
    return dto;
  };

  it('void: the money comes off collections and the family is not billed again', async () => {
    const h = family();
    const dto = await partPaidThenCancelled(h);

    await h.service.voidPayment(SCHOOL, dto.id, 'cheque bounced', ctx);

    expect(h.invoiceRow(KARTIK)).toMatchObject({ status: 'cancelled', amountPaid: 0, amountDue: 0 });
    expect(h.elder()).toMatchObject({ balance: 26650, totalPaid: 0 });
    const posted = h.transactions.at(-1)!.filter(i => i.Put?.Item?.entityType === 'LEDGER_ENTRY').map(i => i.Put.Item);
    expect(posted.map(e => [e.entryType, e.referenceId, e.debit, e.credit])).toEqual([
      ['adjustment', dto.id, 0, -1000],
      ['adjustment', KARTIK, -1000, 0],
    ]);
    expect(h.books()).toEqual([]);
  });

  it('refund: the same rule', async () => {
    const h = family();
    const dto = await partPaidThenCancelled(h);

    await h.service.refund(SCHOOL, dto.id, { amount: 1000, reason: 'returned to the family' } as any, ctx);

    expect(h.invoiceRow(KARTIK)).toMatchObject({ status: 'cancelled', amountPaid: 0, amountDue: 0 });
    expect(h.elder()).toMatchObject({ balance: 26650, totalPaid: 0 });
    expect(h.books()).toEqual([]);
  });

  it('a family payment: only the cancelled invoice’s share is written off', async () => {
    const h = family();
    const dto = await h.service.recordManualPayment(
      SCHOOL,
      request([{ invoiceId: PRIOR, amount: 4100 }, { invoiceId: KARTIK, amount: 1000 }]),
      ctx,
    );
    h.cancel(KARTIK);

    await h.service.voidPayment(SCHOOL, dto.id, 'cheque bounced', ctx);

    expect(h.invoiceRow(PRIOR)).toMatchObject({ status: 'issued', amountPaid: 0, amountDue: 4100 });
    expect(h.invoiceRow(KARTIK)).toMatchObject({ status: 'cancelled', amountPaid: 0, amountDue: 0 });
    // 22,550 previous balance + the prior invoice's 4,100.
    expect(h.elder()).toMatchObject({ balance: 26650, totalPaid: 0 });
    expect(h.books()).toEqual([]);
  });
});
