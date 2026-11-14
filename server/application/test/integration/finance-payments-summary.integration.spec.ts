/**
 * FIN-8.7 — the payments summary over rows the payment services really wrote:
 * completed, partially refunded, fully refunded and voided cash payments.
 * Also checks that the summary's net collected equals the cash the books hold.
 */

import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { PaymentsSummaryService } from '../../microservices/finance/src/payments/payments-summary.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { createInvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import { assertBooks, type BooksLocation } from './finance-books';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-pay-summary-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111187';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222287';

const ctx = {
  tenantId: TENANT,
  userId: 'operator-1',
  email: 'ops@example.com',
  role: 'TenantAdmin',
  jwtToken: 'test-jwt',
  schoolId: SCHOOL,
} as any;

describe('payments summary over real payment rows (local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let accounts: StudentAccountsService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let summary: PaymentsSummaryService;
  let invoiceSeq = 0;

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
    const index = (n: number) => ({
      IndexName: `GSI${n}`,
      KeySchema: [
        { AttributeName: `gsi${n}pk`, KeyType: 'HASH' as const },
        { AttributeName: `gsi${n}sk`, KeyType: 'RANGE' as const },
      ],
      Projection: { ProjectionType: 'ALL' as const },
    });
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
          ...[1, 2].flatMap((n) => [
            { AttributeName: `gsi${n}pk`, AttributeType: 'S' as const },
            { AttributeName: `gsi${n}sk`, AttributeType: 'S' as const },
          ]),
        ],
        GlobalSecondaryIndexes: [index(1), index(2)],
      }),
    );
    docClient = DynamoDBDocumentClient.from(rawClient, { marshallOptions: { removeUndefinedValues: true } });

    process.env.TABLE_NAME = TABLE;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(docClient);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(docClient);

    const identity = financeIdentityStub();
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    let receipt = 0;
    const sequence = {
      nextInvoiceNumber: jest.fn(),
      nextReceiptNumber: jest.fn(async () => `RCP-SUM-${String(++receipt).padStart(5, '0')}`),
    } as any;
    accounts = new StudentAccountsService(ddb, identity);
    invoices = new InvoicesService(
      ddb,
      events,
      identity,
      { getSettings: jest.fn().mockResolvedValue(null) } as any,
      sequence,
      { getByIds: jest.fn().mockResolvedValue([]) } as any,
      accounts,
      logo,
    );
    payments = new PaymentsService(
      ddb,
      events,
      sequence,
      invoices,
      accounts,
      { hasAdapter: jest.fn().mockReturnValue(false) } as any,
      { getEntity: jest.fn().mockResolvedValue(null) } as any,
      identity,
      logo,
    );
    summary = new PaymentsSummaryService(ddb, identity);
  });

  afterAll(async () => {
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  async function issueInvoice(accountId: string, studentId: string, amount: number): Promise<string> {
    const draft = createInvoiceEntity(
      TENANT,
      SCHOOL,
      {
        invoiceNumber: `INV-SUM-${String(++invoiceSeq).padStart(5, '0')}`,
        studentAccountId: accountId,
        studentId,
        studentName: 'Property Student',
        schoolName: 'Property School',
        academicYear: '2083',
        lineItems: [
          {
            id: 'li-1',
            feeStructureId: 'fs-1',
            description: 'Tuition',
            amount,
            quantity: 1,
            discount: 0,
            taxRate: 0,
            taxAmount: 0,
            total: amount,
          } as any,
        ],
        subtotal: amount,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: amount,
        dueDate: '2026-12-15',
        issuedDate: localIsoDate(STUB_TIME_ZONE),
        status: 'draft',
        currency: 'NPR',
      },
      ctx.userId,
    );
    await docClient.send(new PutCommand({ TableName: TABLE, Item: draft }));
    await invoices.issue(SCHOOL, draft.invoiceId, ctx);
    return draft.invoiceId;
  }

  it('counts each status, nets partial refunds, and matches the cash the books hold', async () => {
    const studentId = 'dddddddd-4444-4444-8444-000000000087';
    const account = await accounts.getOrCreate(SCHOOL, studentId, 'Summary Student', ctx);
    const loc: BooksLocation = { doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId };
    const pay = async (amount: number) => {
      const invoiceId = await issueInvoice(account.accountId, studentId, amount);
      return payments.recordManualPayment(SCHOOL, { invoiceId, gateway: 'cash', amount } as any, ctx);
    };

    await pay(4100);
    const partial = await pay(5000);
    const full = await pay(700);
    const voided = await pay(2500);

    await payments.refund(SCHOOL, partial.id, { amount: 1200, reason: 'Fee charged twice by mistake', idempotencyKey: randomUUID() } as any, ctx);
    await payments.refund(SCHOOL, full.id, { amount: 700, reason: 'Student withdrew before term', idempotencyKey: randomUUID() } as any, ctx);
    await payments.voidPayment(SCHOOL, voided.id, 'Entered against the wrong invoice', ctx);
    await assertBooks(loc);

    const today = localIsoDate(STUB_TIME_ZONE);
    const res = await summary.getSummary(SCHOOL, ctx, { from: today, to: today });

    expect(res).toMatchObject({
      completed: { count: 1, amount: 4100 },
      partiallyRefunded: { count: 1, amount: 5000, refundedAmount: 1200, netAmount: 3800 },
      refunded: { count: 1, amount: 700 },
      voided: { count: 1, amount: 2500 },
      pending: { count: 0, amount: 0 },
      failed: { count: 0, amount: 0 },
      netCollected: 7900,
      totalRefunded: 1900,
      totalCount: 4,
    });

    const acc = await accounts.getByAccountId(SCHOOL, account.accountId, ctx);
    expect(acc.totalPaid).toBe(res.netCollected);

    const elsewhere = await summary.getSummary(SCHOOL, ctx, { to: '2000-01-01' });
    expect(elsewhere.totalCount).toBe(0);
    expect(res.truncated).toBe(false);
  });

  it('pages through the index with a page smaller than the result, ranged and unbounded', async () => {
    const today = localIsoDate(STUB_TIME_ZONE);
    const whole = await summary.getSummary(SCHOOL, ctx, { from: today, to: today });
    const unbounded = await summary.getSummary(SCHOOL, ctx);

    const small = new PaymentsSummaryService((summary as any).dynamoDBClient, (summary as any).identityClient);
    small.limits = { ...small.limits, pageSize: 1 };
    const paged = await small.getSummary(SCHOOL, ctx, { from: today, to: today });
    const pagedUnbounded = await small.getSummary(SCHOOL, ctx);

    const strip = (r: any) => ({ ...r, generatedAt: undefined });
    expect(strip(paged)).toEqual(strip(whole));
    expect(strip(pagedUnbounded)).toEqual(strip(unbounded));
    expect(paged.totalCount).toBe(4);

    small.limits = { ...small.limits, maxPages: 2 };
    const cut = await small.getSummary(SCHOOL, ctx);
    expect(cut.truncated).toBe(true);
    expect(cut.totalCount).toBeLessThan(4);
  });
});
