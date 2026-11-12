/**
 * Paying an invoice with the remainder going to the previous (opening)
 * balance, against a REAL local DynamoDB.
 *
 * Why this exists: the account update's condition once carried arithmetic
 * (`if_not_exists(openingBalanceSettled, :zero) + :toOpening <= openingBalance`).
 * DynamoDB accepts that in a SET clause and rejects it in a condition, so
 * every such payment failed with a ValidationException. Unit specs mock the
 * client and passed throughout. Only the real service validates an
 * expression, so this path is exercised here end to end: record, the guard
 * refusing, and void; then the same for a previous balance paid directly.
 *
 * Run (see ./jest.config.js for starting a local DynamoDB):
 *   cd server/application
 *   NODE_OPTIONS=--experimental-vm-modules LOCALSTACK_ENDPOINT=http://localhost:8000 \
 *     npx jest --config test/integration/jest.config.js finance-opening-balance-payment
 */

import 'reflect-metadata';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  ListTablesCommand,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';
import type { InvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-opening-${Date.now()}`;

const TENANT = 'aaaaaaaa-1111-1111-1111-111111111111';
const SCHOOL = 'bbbbbbbb-2222-2222-2222-222222222222';
const STUDENT = 'cccccccc-3333-3333-3333-333333333333';
const ACCOUNT_ID = `acct-${STUDENT}`;
const INVOICE_1 = 'a0000000-0000-4000-8000-00000000000a';
const INVOICE_2 = 'b0000000-0000-4000-8000-00000000000b';

const ctx = {
  tenantId: TENANT,
  userId: 'operator-1',
  email: 'ops@example.com',
  role: 'TenantAdmin',
  jwtToken: 'test-jwt',
  schoolId: SCHOOL,
} as any;

function seedInvoice(invoiceId: string, amountDue: number, dueDate: string, invoiceNumber: string): InvoiceEntity {
  const now = '2026-07-01T00:00:00.000Z';
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.invoice(SCHOOL, invoiceId),
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber,
    studentAccountId: ACCOUNT_ID,
    studentId: STUDENT,
    studentName: 'Sunita Rai',
    schoolId: SCHOOL,
    schoolName: 'Integration Test School',
    academicYear: '2025-2026',
    lineItems: [
      {
        id: 'li-1',
        feeStructureId: 'fs-1',
        description: 'Tuition',
        amount: amountDue,
        quantity: 1,
        discount: 0,
        taxRate: 0,
        taxAmount: 0,
        total: amountDue,
      },
    ],
    subtotal: amountDue,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: amountDue,
    amountPaid: 0,
    amountDue,
    currency: 'NPR',
    dueDate,
    issuedDate: '2026-07-01',
    status: 'issued',
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL),
    gsi1sk: `INVOICE#issued#${dueDate}`,
    gsi2pk: GSIKeyBuilder.studentScope(TENANT, STUDENT),
    gsi2sk: `INVOICE#${now}`,
    gsi3pk: '',
    gsi3sk: '',
    createdAt: now,
    createdBy: 'seeder',
    updatedAt: now,
    updatedBy: 'seeder',
    version: 1,
  } as InvoiceEntity;
}

/**
 * Owes 5,000 from before and two invoices (2,000 and 1,500). The settled
 * counter is ABSENT, as on an account whose previous balance has never been
 * paid: the first settlement must create it.
 */
function seedAccount() {
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.billingAccount(SCHOOL, STUDENT),
    entityType: 'BILLING_ACCOUNT',
    accountId: ACCOUNT_ID,
    schoolId: SCHOOL,
    studentId: STUDENT,
    studentName: 'Sunita Rai',
    balance: 8500,
    totalPaid: 0,
    lastPaymentDate: null,
    openingBalance: 5000,
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL),
    gsi1sk: `ACCOUNT#${STUDENT}`,
    createdAt: '2026-07-01T00:00:00.000Z',
    createdBy: 'seeder',
    updatedAt: '2026-07-01T00:00:00.000Z',
    updatedBy: 'seeder',
    version: 1,
  };
}

describe('invoice + previous balance payment against local DynamoDB', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let ddbService: DynamoDBClientService;
  let paymentsService: PaymentsService;
  let invoices: InvoicesService;

  let firstPaymentId: string;
  let directPaymentId: string;
  let secondPaymentId: string;

  async function getRow(entityKey: string): Promise<Record<string, any> | undefined> {
    const res = await docClient.send(
      new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey } }),
    );
    return res.Item;
  }
  const account = () => getRow(EntityKeyBuilder.billingAccount(SCHOOL, STUDENT));
  const invoice = (id: string) => getRow(EntityKeyBuilder.invoice(SCHOOL, id));

  async function ledger(): Promise<Record<string, any>[]> {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': TENANT, ':p': `LEDGER#${ACCOUNT_ID}#` },
      }),
    );
    return res.Items ?? [];
  }

  beforeAll(async () => {
    rawClient = new DynamoDBClient({
      endpoint: ENDPOINT,
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });

    try {
      await rawClient.send(new ListTablesCommand({ Limit: 1 }));
    } catch (error) {
      throw new Error(
        `Local DynamoDB is not reachable at ${ENDPOINT}. See test/integration/jest.config.js. ` +
          `Underlying error: ${(error as Error).message}`,
      );
    }

    await rawClient.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'tenantId', KeyType: 'HASH' },
          { AttributeName: 'entityKey', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: [
          { AttributeName: 'tenantId', AttributeType: 'S' },
          { AttributeName: 'entityKey', AttributeType: 'S' },
          { AttributeName: 'gsi1pk', AttributeType: 'S' },
          { AttributeName: 'gsi1sk', AttributeType: 'S' },
          { AttributeName: 'gsi2pk', AttributeType: 'S' },
          { AttributeName: 'gsi2sk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'GSI1',
            KeySchema: [
              { AttributeName: 'gsi1pk', KeyType: 'HASH' },
              { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'GSI2',
            KeySchema: [
              { AttributeName: 'gsi2pk', KeyType: 'HASH' },
              { AttributeName: 'gsi2sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      }),
    );

    docClient = DynamoDBDocumentClient.from(rawClient, {
      marshallOptions: { removeUndefinedValues: true },
    });

    for (const item of [
      seedInvoice(INVOICE_1, 2000, '2026-07-01', 'INV-2083-0001'),
      seedInvoice(INVOICE_2, 1500, '2026-08-01', 'INV-2083-0002'),
      seedAccount(),
    ]) {
      await docClient.send(new PutCommand({ TableName: TABLE, Item: item }));
    }

    // Real DynamoDBClientService — only the TVM credential hop is stubbed.
    process.env.TABLE_NAME = TABLE;
    ddbService = new DynamoDBClientService();
    jest.spyOn(ddbService, 'getClient').mockResolvedValue(docClient);

    const identityStub = {
      getStudentInfo: jest.fn().mockResolvedValue(null),
      getUserDisplayName: jest.fn().mockResolvedValue('Operator One'),
      getSchoolName: jest.fn().mockResolvedValue(null),
      getWorkspaceSettings: jest.fn().mockResolvedValue({ regional: { defaultCurrency: 'NPR' } }),
    } as any;
    // Post-commit events are not what this suite is about: any publish resolves.
    const eventsStub = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) }) as any;
    const financeAuditStub = { emit: jest.fn().mockResolvedValue(undefined) } as any;

    const studentAccountsService = new StudentAccountsService(ddbService, identityStub, financeAuditStub);
    const invoicesService = new InvoicesService(
      ddbService,
      eventsStub,
      identityStub,
      { getSettings: jest.fn().mockResolvedValue(null) } as any,
      { nextInvoiceNumber: jest.fn() } as any,
      { getByIds: jest.fn().mockResolvedValue([]) } as any,
      studentAccountsService,
      { optimize: jest.fn(async (u: any) => u) } as any,
    );
    invoices = invoicesService;
    let receipt = 0;
    paymentsService = new PaymentsService(
      ddbService,
      eventsStub,
      { nextReceiptNumber: jest.fn(async () => `RCP-IT-${String(++receipt).padStart(4, '0')}`) } as any,
      invoicesService,
      studentAccountsService,
      {} as any,
      {} as any,
      identityStub,
      { optimize: jest.fn(async (u: any) => u) } as any,
    );
  });

  afterAll(async () => {
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  it('1. records 3,000 against a 2,000 invoice: the invoice is paid and 1,000 settles the previous balance', async () => {
    const result = await paymentsService.recordManualPayment(
      SCHOOL,
      { invoiceId: INVOICE_1, gateway: 'cash', amount: 3000 } as any,
      ctx,
    );
    firstPaymentId = result.id;

    expect(result.status).toBe('completed');
    expect(result.applications).toEqual([
      { targetType: 'invoice', invoiceId: INVOICE_1, amount: 2000 },
      { targetType: 'opening_balance', amount: 1000 },
    ]);

    expect(await invoice(INVOICE_1)).toMatchObject({ status: 'paid', amountPaid: 2000, amountDue: 0 });
    // The counter did not exist before this write: the SET created it.
    expect(await account()).toMatchObject({
      balance: 5500,
      totalPaid: 3000,
      openingBalance: 5000,
      openingBalanceSettled: 1000,
      version: 2,
    });
    expect((await ledger()).map(e => e.credit).sort()).toEqual([1000, 2000]);
  });

  it('2. a payment sized from a stale, larger previous balance is refused whole', async () => {
    // As if the previous balance was revised down between the read and the
    // write: the service plans against 6,000 while the row holds 5,000.
    const realGetItem = ddbService.getItem.bind(ddbService);
    const accountKey = EntityKeyBuilder.billingAccount(SCHOOL, STUDENT);
    const spy = jest.spyOn(ddbService, 'getItem').mockImplementation(async (...args: any[]) => {
      const row: any = await (realGetItem as any)(...args);
      return args[2] === accountKey && row ? { ...row, openingBalance: 6000 } : row;
    });

    const before = { account: await account(), invoice: await invoice(INVOICE_2), ledger: (await ledger()).length };
    try {
      await expect(
        paymentsService.recordManualPayment(SCHOOL, { invoiceId: INVOICE_2, gateway: 'cash', amount: 6500 } as any, ctx),
      ).rejects.toMatchObject({ response: { code: 'CONCURRENT_UPDATE' } });
    } finally {
      spy.mockRestore();
    }

    expect(await account()).toEqual(before.account);
    expect(await invoice(INVOICE_2)).toEqual(before.invoice);
    expect(await ledger()).toHaveLength(before.ledger);
  });

  it('3. a second payment may settle exactly what remains, and no more', async () => {
    // 1,500 invoice + 4,000 remaining = 5,500 allocatable.
    await expect(
      paymentsService.recordManualPayment(SCHOOL, { invoiceId: INVOICE_2, gateway: 'cash', amount: 5500.01 } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_EXCEEDS_ALLOCATABLE' } });

    const second = await paymentsService.recordManualPayment(SCHOOL, { invoiceId: INVOICE_2, gateway: 'cash', amount: 5500 } as any, ctx);
    secondPaymentId = second.id;

    expect(await invoice(INVOICE_2)).toMatchObject({ status: 'paid', amountDue: 0 });
    expect(await account()).toMatchObject({ balance: 0, totalPaid: 8500, openingBalanceSettled: 5000, version: 3 });
  });

  it('4. voiding the first payment returns the invoice and the previous balance in one write', async () => {
    const result = await paymentsService.voidPayment(SCHOOL, firstPaymentId, 'keyed against the wrong student', ctx);
    expect(result.status).toBe('cancelled');

    expect(await invoice(INVOICE_1)).toMatchObject({ amountPaid: 0, amountDue: 2000 });
    expect(await account()).toMatchObject({
      balance: 3000,
      totalPaid: 5500,
      openingBalanceSettled: 4000,
      version: 4,
    });
    // Four payment credits, then two reversing entries.
    const entries = await ledger();
    expect(entries).toHaveLength(6);
    expect(entries.filter(e => e.entryType === 'adjustment').map(e => e.credit).sort()).toEqual([-1000, -2000].sort());
  });

  it('5. a second void of the same payment is refused, and nothing changes', async () => {
    // The first payment is already cancelled; voiding it again must not
    // return its 1,000 a second time.
    const before = await account();
    await expect(
      paymentsService.voidPayment(SCHOOL, firstPaymentId, 'again', ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_VOID_NOT_COMPLETED' } });
    expect(await account()).toEqual(before);
  });

  // ── Paying the previous balance directly, through applications[] ──────

  const DIRECT_KEY = 'd0000000-0000-4000-8000-00000000000d';
  const direct = (amount: number): any => ({
    gateway: 'cash',
    amount,
    idempotencyKey: DIRECT_KEY,
    applications: [{ targetType: 'opening_balance', studentId: STUDENT, amount }],
  });

  it('6. a previous balance can be paid on its own, with no invoice', async () => {
    // 1,000 of the 5,000 remains after test 4.
    const result = await paymentsService.recordManualPayment(SCHOOL, direct(1000), ctx);
    directPaymentId = result.id;

    expect(result.invoiceId).toBeNull();
    expect(result.applications).toEqual([{ targetType: 'opening_balance', studentId: STUDENT, amount: 1000 }]);
    const row = await getRow(EntityKeyBuilder.payment(SCHOOL, result.id));
    expect(row).toMatchObject({ studentId: STUDENT, studentAccountId: ACCOUNT_ID, currency: 'NPR' });
    expect(row?.gsi2pk).toBeDefined();

    expect(await account()).toMatchObject({ balance: 2000, totalPaid: 6500, openingBalanceSettled: 5000, version: 5 });
    expect(await invoice(INVOICE_1)).toMatchObject({ amountPaid: 0, amountDue: 2000 });
  });

  it('7. a retry with the same key returns the same payment and writes nothing', async () => {
    const before = await account();
    const again = await paymentsService.recordManualPayment(SCHOOL, direct(1000), ctx);
    expect(again.id).toBe(directPaymentId);
    expect(await account()).toEqual(before);
  });

  it('8. voiding it returns the previous balance', async () => {
    await paymentsService.voidPayment(SCHOOL, directPaymentId, 'wrong student', ctx);
    expect(await account()).toMatchObject({ balance: 3000, totalPaid: 5500, openingBalanceSettled: 4000, version: 6 });
  });

  it('9. a full refund of an invoice + previous balance payment returns both in one write', async () => {
    // The second payment: 1,500 to its invoice and 4,000 to the previous balance.
    const result = await paymentsService.refund(SCHOOL, secondPaymentId, { amount: 5500, reason: 'paid twice' } as any, ctx);
    expect(result.status).toBe('refunded');

    expect(await invoice(INVOICE_2)).toMatchObject({ amountPaid: 0, amountDue: 1500 });
    expect(await account()).toMatchObject({ balance: 8500, totalPaid: 0, openingBalanceSettled: 0, version: 7 });
    const refunds = (await ledger()).filter(e => e.entryType === 'refund');
    expect(refunds.map(e => e.credit).sort()).toEqual([-1500, -4000].sort());
  });

  it('10. a second refund of the same payment is refused, and nothing changes', async () => {
    const before = await account();
    await expect(
      paymentsService.refund(SCHOOL, secondPaymentId, { amount: 100, reason: 'again' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_REFUND_NOT_ELIGIBLE' } });
    expect(await account()).toEqual(before);
  });
  // ── Refund of a plain single-invoice payment, and reversal on a cancelled
  //    invoice. Each asserts against the rows as they stood just before, so
  //    the tests above can change without re-deriving these figures.

  let plainPaymentId: string;

  it('11. a partial refund of a single-invoice payment is one write', async () => {
    const paid = await paymentsService.recordManualPayment(
      SCHOOL,
      { invoiceId: INVOICE_1, gateway: 'cash', amount: 2000 } as any,
      ctx,
    );
    plainPaymentId = paid.id;
    const before = (await account())!;

    const result = await paymentsService.refund(SCHOOL, plainPaymentId, { amount: 500, reason: 'overcharged' } as any, ctx);

    expect(result.status).toBe('partially_refunded');
    expect(await invoice(INVOICE_1)).toMatchObject({ amountPaid: 1500, amountDue: 500, status: 'partially_paid' });
    expect(await account()).toMatchObject({
      balance: before.balance + 500,
      totalPaid: before.totalPaid - 500,
      version: before.version + 1,
    });
  });

  it('12. refunding the rest returns the invoice to issued', async () => {
    const before = (await account())!;

    const result = await paymentsService.refund(SCHOOL, plainPaymentId, { amount: 1500, reason: 'withdrawn' } as any, ctx);

    expect(result.status).toBe('refunded');
    expect(await invoice(INVOICE_1)).toMatchObject({ amountPaid: 0, amountDue: 2000, status: 'issued' });
    expect(await account()).toMatchObject({
      balance: before.balance + 1500,
      totalPaid: before.totalPaid - 1500,
      version: before.version + 1,
    });
    expect((await getRow(EntityKeyBuilder.payment(SCHOOL, plainPaymentId)))?.refunds).toHaveLength(2);
  });

  it('13. voiding a payment on an invoice cancelled afterwards lowers collections and leaves the balance alone', async () => {
    const paid = await paymentsService.recordManualPayment(
      SCHOOL,
      { invoiceId: INVOICE_2, gateway: 'cheque', amount: 500 } as any,
      ctx,
    );
    await invoices.update(SCHOOL, INVOICE_2, { status: 'cancelled' } as any, ctx);
    expect(await invoice(INVOICE_2)).toMatchObject({ status: 'cancelled', amountDue: 0, amountPaid: 500 });
    const before = (await account())!;

    await paymentsService.voidPayment(SCHOOL, paid.id, 'cheque bounced', ctx);

    expect(await invoice(INVOICE_2)).toMatchObject({ status: 'cancelled', amountDue: 0, amountPaid: 0 });
    expect(await account()).toMatchObject({
      balance: before.balance,
      totalPaid: before.totalPaid - 500,
      version: before.version + 1,
    });
    const againstInvoice = (await ledger()).filter(e => e.referenceId === INVOICE_2 && e.debit < 0);
    expect(againstInvoice.map(e => e.debit).sort((a, b) => a - b)).toEqual([-1000, -500]);
  });
});
