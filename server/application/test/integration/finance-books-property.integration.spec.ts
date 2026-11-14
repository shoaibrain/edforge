/**
 * Books property test: seeded random sequences of finance operations against a
 * real local DynamoDB, with `assertBooks()` after every step.
 *
 * Each sequence works one student's account: a previous balance and its
 * revisions up and down, invoices, part and full payments (spilling over onto the previous balance), payments
 * of the previous balance alone, voids, refunds, cancellations and
 * write-offs. A step the service refuses with a finance error code is fine;
 * the books must hold whatever it decides. Any other error fails the test.
 *
 * Kept out of the generator, because they are known findings with their own
 * `it.failing` reproductions in finance-audit-characterization:
 *   - F-05 amounts with paisa: every amount is whole rupees.
 *   - F-02 online payments confirmed by the sweep: only cash is recorded.
 *
 * Reproduce a failure with the seed it prints:
 *   FINANCE_PROPERTY_SEED=<seed> npm run test:integration -- finance-books-property
 */

import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { createInvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { EntityKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import { assertBooks, readBooks, type BooksLocation } from './finance-books';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-property-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111112';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222223';
const STEPS = 25;
const SEEDS = process.env.FINANCE_PROPERTY_SEED
  ? [Number(process.env.FINANCE_PROPERTY_SEED)]
  : [1, 7, 42, 2083, 31337, 990001];

const ctx = {
  tenantId: TENANT,
  userId: 'operator-1',
  email: 'ops@example.com',
  role: 'TenantAdmin',
  jwtToken: 'test-jwt',
  schoolId: SCHOOL,
} as any;

/** mulberry32: small, seedable, good enough to pick operations. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T | undefined => (xs.length ? xs[int(0, xs.length - 1)] : undefined);
  return { next, int, pick };
}

/** A refusal the service is entitled to make: an HttpException carrying a finance error code. */
function isDomainRefusal(error: unknown): boolean {
  const response = (error as { response?: { code?: unknown } })?.response;
  return typeof response?.code === 'string';
}

describe('finance books hold under random operation sequences (real local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let accounts: StudentAccountsService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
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
      nextReceiptNumber: jest.fn(async () => `RCP-PROP-${String(++receipt).padStart(5, '0')}`),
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
        invoiceNumber: `INV-PROP-${String(++invoiceSeq).padStart(5, '0')}`,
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

  async function paymentRow(paymentId: string): Promise<Record<string, any>> {
    const res = await docClient.send(
      new GetCommand({
        TableName: TABLE,
        Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.payment(SCHOOL, paymentId) },
      }),
    );
    return res.Item ?? {};
  }

  it.each(SEEDS)('seed %i: every step leaves the books holding', async (seed) => {
    const r = rng(seed);
    const studentId = `dddddddd-4444-4444-8444-${String(seed).padStart(12, '0')}`;
    const account = await accounts.getOrCreate(SCHOOL, studentId, `Student ${seed}`, ctx);
    const loc: BooksLocation = { doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId };
    const paymentIds: string[] = [];
    const trail: string[] = [];

    if (r.next() < 0.75) {
      const amount = r.int(1, 40) * 100;
      await accounts.setOpeningBalance(SCHOOL, account.accountId, amount, '2026-10-29', 'Previous due', ctx);
      trail.push(`opening ${amount}`);
    }

    const ops: Record<string, () => Promise<string>> = {
      async issue() {
        const amount = r.int(1, 60) * 100;
        await issueInvoice(account.accountId, studentId, amount);
        return `issue ${amount}`;
      },
      async pay() {
        const open = (await readBooks(loc)).invoices.filter((i: any) =>
          ['issued', 'partially_paid', 'overdue'].includes(i.status),
        ) as any[];
        const inv = r.pick(open);
        if (!inv) return 'pay: nothing open';
        // Up to 1.5× what is due, so some payments spill onto the previous balance or are refused.
        const amount = r.int(1, Math.max(1, Math.floor(inv.amountDue * 1.5)));
        const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv.invoiceId, gateway: 'cash', amount } as any, ctx);
        paymentIds.push(p.id);
        return `pay ${amount} on ${inv.invoiceNumber}`;
      },
      async payPrevious() {
        const { account: a } = await readBooks(loc);
        const remaining = (a.openingBalance ?? 0) - (a.openingBalanceSettled ?? 0);
        if (remaining <= 0) return 'payPrevious: nothing remaining';
        const amount = r.int(1, remaining);
        const p = await payments.recordManualPayment(
          SCHOOL,
          {
            gateway: 'cash',
            amount,
            idempotencyKey: randomUUID(),
            applications: [{ targetType: 'opening_balance', studentId, amount }],
          } as any,
          ctx,
        );
        paymentIds.push(p.id);
        return `payPrevious ${amount}`;
      },
      async revise() {
        const { account: a } = await readBooks(loc);
        if (a.openingBalance == null) return 'revise: no previous balance';
        // From a little below what was collected (refused) to well above the current figure.
        const amount = Math.max(0, (a.openingBalanceSettled ?? 0) + r.int(-5, 30) * 100);
        await accounts.setOpeningBalance(SCHOOL, account.accountId, amount, '2026-10-29', 'Corrected previous due', ctx, {
          confirmExistingHistory: true,
        });
        return `revise to ${amount}`;
      },
      async void() {
        const id = r.pick(paymentIds);
        if (!id) return 'void: no payment';
        await payments.voidPayment(SCHOOL, id, 'property test void', ctx);
        return `void ${id}`;
      },
      async refund() {
        const id = r.pick(paymentIds);
        if (!id) return 'refund: no payment';
        const p = await paymentRow(id);
        const refunded = (p.refunds ?? []).reduce((s: number, x: any) => s + (x.status === 'completed' ? x.amount : 0), 0);
        const left = (p.amount ?? 0) - refunded;
        const amount = r.next() < 0.5 ? Math.max(1, left) : r.int(1, Math.max(1, left));
        await payments.refund(SCHOOL, id, { amount, reason: 'Property test refund of collected fee' } as any, ctx);
        return `refund ${amount} of ${id}`;
      },
      async cancel() {
        const inv = r.pick((await readBooks(loc)).invoices as any[]);
        if (!inv) return 'cancel: no invoice';
        await invoices.update(SCHOOL, inv.invoiceId, { status: 'cancelled', reason: 'Raised in error' } as any, ctx);
        return `cancel ${inv.invoiceNumber}`;
      },
      async writeOff() {
        const inv = r.pick((await readBooks(loc)).invoices as any[]);
        if (!inv) return 'writeOff: no invoice';
        if (inv.status === 'issued' || inv.status === 'partially_paid') {
          await invoices.update(SCHOOL, inv.invoiceId, { status: 'overdue' } as any, ctx);
        }
        await invoices.update(SCHOOL, inv.invoiceId, { status: 'written_off', reason: 'Unrecoverable' } as any, ctx);
        return `writeOff ${inv.invoiceNumber}`;
      },
    };
    const weighted = ['issue', 'issue', 'issue', 'pay', 'pay', 'pay', 'payPrevious', 'revise', 'void', 'refund', 'cancel', 'writeOff'];

    for (let step = 0; step < STEPS; step++) {
      const name = r.pick(weighted)!;
      let note: string;
      try {
        note = await ops[name]();
      } catch (error) {
        if (!isDomainRefusal(error)) {
          throw new Error(`seed ${seed} step ${step} (${name}) threw: ${(error as Error).message}\n${trail.join('\n')}`);
        }
        note = `${name} refused: ${(error as any).response.code}`;
      }
      trail.push(note);
      try {
        await assertBooks(loc);
      } catch (error) {
        throw new Error(`seed ${seed} after step ${step}:\n${trail.join('\n')}\n\n${(error as Error).message}`);
      }
    }
  });
});
