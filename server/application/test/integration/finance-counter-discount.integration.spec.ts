/**
 * #1484 — a fee-line discount given while a payment is taken: one
 * transaction with the payment, taken back by a void. Real services against a
 * local DynamoDB; the books are checked independently with `assertBooks`.
 *
 * Run: npm run test:integration -- finance-counter-discount
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { createInvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import { assertBooks } from './finance-books';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-counter-discount-${Date.now()}`;
const TIME_ZONE = 'Asia/Kathmandu';
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111111d1';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222222d1';

const as = (userId: string) =>
  ({ tenantId: TENANT, userId, email: `${userId}@example.test`, role: 'TenantUser', jwtToken: 'test-jwt', schoolId: SCHOOL }) as any;
const principal = as('principal-1');
const accountant = as('accountant-1');
const SCHOOL_ROLES: Record<string, string[]> = { 'principal-1': ['Principal'], 'accountant-1': ['Accountant'] };

const FIGURES = ['lineItems', 'subtotal', 'discountTotal', 'taxTotal', 'grandTotal', 'taxSummary', 'amountPaid', 'amountDue', 'status'] as const;
const figures = (row: Record<string, unknown>) => Object.fromEntries(FIGURES.map(k => [k, row[k]]));

describe('counter discount at payment (real local DynamoDB)', () => {
  const flag = process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED;
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let accounts: StudentAccountsService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let studentSeq = 0;
  let invoiceSeq = 0;

  async function newStudent() {
    const n = ++studentSeq;
    const studentId = `cccccccc-3333-4333-8333-d1${String(n).padStart(10, '0')}`;
    const account = await accounts.getOrCreate(SCHOOL, studentId, `Student ${n}`, principal);
    return { studentId, accountId: account.accountId };
  }
  type Student = Awaited<ReturnType<typeof newStudent>>;

  const books = (s: Student) =>
    assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
  const read = async (entityKey: string) =>
    (await docClient.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey } }))).Item as any;
  const invoiceRow = (id: string) => read(`INVOICE#${SCHOOL}#${id}`);
  const accountRow = (s: Student) => read(`BILLING_ACCOUNT#${SCHOOL}#${s.studentId}`);
  const ledger = async (s: Student) => {
    const account = await accountRow(s);
    const out = await docClient.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      ExpressionAttributeValues: { ':t': TENANT, ':p': `LEDGER#${account.accountId}#` },
    }));
    return (out.Items ?? []) as any[];
  };

  /** Tuition 3000 untaxed, Computer Lab 1000 at 13% VAT: grand total 4130. */
  async function issuedInvoice(student: Student): Promise<string> {
    const n = ++invoiceSeq;
    const draft = createInvoiceEntity(
      TENANT,
      SCHOOL,
      {
        invoiceNumber: `INV-CD-${String(n).padStart(4, '0')}`,
        studentAccountId: student.accountId,
        studentId: student.studentId,
        studentName: 'Discount Student',
        schoolName: 'Discount School',
        academicYear: '2083',
        lineItems: [
          { id: 'tuition', feeStructureId: 'fs-tuition', description: 'Tuition', amount: 3000, quantity: 1, discount: 0, taxRate: 0, taxAmount: 0, total: 3000 } as any,
          { id: 'lab', feeStructureId: 'fs-lab', description: 'Computer Lab', amount: 1000, quantity: 1, discount: 0, taxRate: 13, taxType: 'vat', taxAmount: 130, total: 1130 } as any,
        ],
        subtotal: 4000,
        taxTotal: 130,
        discountTotal: 0,
        grandTotal: 4130,
        taxSummary: [
          { taxType: 'none', taxableAmount: 3000, taxRate: 0, taxAmount: 0 },
          { taxType: 'vat', taxableAmount: 1000, taxRate: 13, taxAmount: 130 },
        ],
        dueDate: '2026-12-15',
        issuedDate: localIsoDate(TIME_ZONE),
        status: 'draft',
        currency: 'NPR',
      },
      principal.userId,
    );
    await docClient.send(new PutCommand({ TableName: TABLE, Item: draft }));
    await invoices.issue(SCHOOL, draft.invoiceId, accountant);
    return draft.invoiceId;
  }

  beforeAll(async () => {
    process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED = 'true';
    rawClient = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    try {
      await rawClient.send(new ListTablesCommand({ Limit: 1 }));
    } catch (error) {
      throw new Error(`Local DynamoDB is not reachable at ${ENDPOINT}: ${(error as Error).message}`);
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
          ...[1, 2].flatMap(n => [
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

    const identity = financeIdentityStub({
      getTenantTimezone: jest.fn().mockResolvedValue(TIME_ZONE),
      getSchoolRoles: jest.fn(async (userId: string) => SCHOOL_ROLES[userId] ?? []),
      getStudentInfo: jest.fn(async (studentId: string) => ({ studentId, schoolId: SCHOOL })),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    let receipt = 0;
    const sequence = {
      nextInvoiceNumber: jest.fn(),
      nextReceiptNumber: jest.fn(async () => `RCP-CD-${String(++receipt).padStart(4, '0')}`),
    } as any;
    accounts = new StudentAccountsService(ddb, identity);
    invoices = new InvoicesService(
      ddb, events, identity,
      { getSettings: jest.fn().mockResolvedValue(null) } as any,
      sequence,
      { getByIds: jest.fn().mockResolvedValue([]) } as any,
      accounts, logo,
    );
    const gatewayRegistry = { hasAdapter: jest.fn().mockReturnValue(false) } as any;
    const gatewayConfigs = { getEntity: jest.fn().mockResolvedValue(null) } as any;
    payments = new PaymentsService(ddb, events, sequence, invoices, accounts, gatewayRegistry, gatewayConfigs, identity, logo);
  });

  afterAll(async () => {
    if (flag === undefined) delete process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED;
    else process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED = flag;
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  const labDiscount = (inv: string, amount: number, key = randomUUID()) => ({
    invoiceId: inv, amount, gateway: 'cash', idempotencyKey: key,
    discounts: [{ lineItemId: 'lab', amount: 500 }], discountReason: 'Lab not used this month',
  }) as any;

  it('discounts a taxed line and takes the money in one transaction; a retry replays; another discount on the key is refused', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s);
    const key = randomUUID();

    // Lab 1000 − 500 = 500, VAT 65: the discount takes 565 off; 4130 − 565 = 3565.
    const p = await payments.recordManualPayment(SCHOOL, labDiscount(inv, 3565, key), principal);
    const row = await invoiceRow(inv);
    expect(row).toMatchObject({ grandTotal: 3565, discountTotal: 500, taxTotal: 65, amountPaid: 3565, amountDue: 0, status: 'paid' });
    expect(row.lineItems[1]).toMatchObject({ id: 'lab', discount: 500, taxAmount: 65, total: 565, discountReason: 'Lab not used this month' });
    expect(row.taxSummary).toContainEqual({ taxType: 'vat', taxableAmount: 500, taxRate: 13, taxAmount: 65 });
    expect(row.counterDiscounts).toEqual([expect.objectContaining({ paymentId: p.id, lineItemId: 'lab', discount: 500, tax: -65, total: -565 })]);
    expect(p.discounts).toEqual([{ invoiceId: inv, studentId: s.studentId, lineItemId: 'lab', description: 'Computer Lab', amount: 500, reduction: 565, reason: 'Lab not used this month' }]);
    const rows = await ledger(s);
    expect(rows.filter(r => r.entryType === 'discount')).toEqual([expect.objectContaining({ debit: -565, credit: 0, referenceId: p.id })]);
    expect(await accountRow(s)).toMatchObject({ balance: 0, totalPaid: 3565 });
    await books(s);

    const again = await payments.recordManualPayment(SCHOOL, labDiscount(inv, 3565, key), principal);
    expect(again.id).toBe(p.id);
    expect((await ledger(s)).length).toBe(rows.length);

    await expect(
      payments.recordManualPayment(SCHOOL, { ...labDiscount(inv, 3565, key), discounts: [{ lineItemId: 'lab', amount: 400 }] }, principal),
    ).rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    await books(s);
  });

  it('a concurrent change to the invoice rolls everything back', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s);
    const before = await invoiceRow(inv);
    const ledgerBefore = (await ledger(s)).length;

    const getEntity = invoices.getEntity.bind(invoices);
    const spy = jest.spyOn(invoices, 'getEntity').mockImplementationOnce(async (...args: Parameters<InvoicesService['getEntity']>) => {
      const stale = await getEntity(...args);
      await docClient.send(new UpdateCommand({
        TableName: TABLE,
        Key: { tenantId: TENANT, entityKey: stale.entityKey },
        UpdateExpression: 'SET #v = #v + :one',
        ExpressionAttributeNames: { '#v': 'version' },
        ExpressionAttributeValues: { ':one': 1 },
      }));
      return stale;
    });

    await expect(payments.recordManualPayment(SCHOOL, labDiscount(inv, 1000), principal))
      .rejects.toMatchObject({ status: 409, response: { code: 'CONCURRENT_UPDATE' } });
    spy.mockRestore();

    expect(figures(await invoiceRow(inv))).toEqual(figures(before));
    expect((await ledger(s)).length).toBe(ledgerBefore);
    expect(await accountRow(s)).toMatchObject({ balance: 4130, totalPaid: 0 });
    await books(s);
  });

  it('an Accountant is refused, and nothing is written', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s);
    await expect(payments.recordManualPayment(SCHOOL, labDiscount(inv, 1000), accountant))
      .rejects.toMatchObject({ status: 403, response: { code: 'APPROVER_REQUIRED', params: { action: 'counter_discount' } } });
    expect((await invoiceRow(inv)).grandTotal).toBe(4130);
    await books(s);
  });

  it('a void puts the invoice back exactly as it was before the payment', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s);
    const before = await invoiceRow(inv);

    const p = await payments.recordManualPayment(SCHOOL, labDiscount(inv, 1000), principal);
    expect(await invoiceRow(inv)).toMatchObject({ grandTotal: 3565, amountDue: 2565, status: 'partially_paid' });
    await books(s);

    await payments.voidPayment(SCHOOL, p.id, 'Cheque bounced', principal);
    const after = await invoiceRow(inv);
    expect(figures(after)).toEqual({ ...figures(before), status: 'issued' });
    expect(after.counterDiscounts).toEqual([]);
    expect(await accountRow(s)).toMatchObject({ balance: 4130, totalPaid: 0 });
    await books(s);
  });

  it('a void after the invoice was written off returns the money only; the books hold', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s);
    const p = await payments.recordManualPayment(SCHOOL, labDiscount(inv, 1000), principal);
    await invoices.update(SCHOOL, inv, { status: 'written_off', reason: 'Family left the country' } as any, principal);
    await books(s);

    await payments.voidPayment(SCHOOL, p.id, 'Cheque bounced', principal);
    const row = await invoiceRow(inv);
    expect(row).toMatchObject({ status: 'written_off', grandTotal: 3565, amountPaid: 0 });
    expect(row.counterDiscounts).toHaveLength(1);
    expect(await accountRow(s)).toMatchObject({ balance: 0 });
    await books(s);
  });

  it('a payment over two invoices clears one by its discount alone; a void restores both', async () => {
    const s = await newStudent();
    const first = await issuedInvoice(s);
    const second = await issuedInvoice(s);
    const beforeFirst = await invoiceRow(first);
    const beforeSecond = await invoiceRow(second);

    // First: tuition 3000 + lab 1130 = 4130; discounting both lines fully clears it.
    const p = await payments.recordManualPayment(SCHOOL, {
      amount: 2000, gateway: 'cheque', idempotencyKey: randomUUID(),
      applications: [
        { invoiceId: first, amount: 0, discounts: [{ lineItemId: 'tuition', amount: 3000 }, { lineItemId: 'lab', amount: 1000 }], discountReason: 'Hardship waiver' },
        { invoiceId: second, amount: 2000 },
      ],
    } as any, principal);

    expect(await invoiceRow(first)).toMatchObject({ grandTotal: 0, amountPaid: 0, amountDue: 0, status: 'paid' });
    expect(await invoiceRow(second)).toMatchObject({ amountPaid: 2000, amountDue: 2130, status: 'partially_paid' });
    expect(p.applications).toEqual([{ targetType: 'invoice', invoiceId: second, amount: 2000 }]);
    expect(await accountRow(s)).toMatchObject({ balance: 2130, totalPaid: 2000 });
    await books(s);

    await payments.voidPayment(SCHOOL, p.id, 'Recorded against the wrong family', principal);
    expect(figures(await invoiceRow(first))).toEqual(figures(beforeFirst));
    expect(figures(await invoiceRow(second))).toEqual(figures(beforeSecond));
    expect(await accountRow(s)).toMatchObject({ balance: 8260, totalPaid: 0 });
    await books(s);
  });

  it('a void after a later payment on the same invoice takes back only its own money and discount', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s);
    const first = await payments.recordManualPayment(SCHOOL, labDiscount(inv, 1000), principal);
    await payments.recordManualPayment(SCHOOL, { invoiceId: inv, amount: 500, gateway: 'cash', idempotencyKey: randomUUID() } as any, principal);
    expect(await invoiceRow(inv)).toMatchObject({ grandTotal: 3565, amountPaid: 1500, amountDue: 2065 });

    await payments.voidPayment(SCHOOL, first.id, 'Cheque bounced', principal);
    expect(await invoiceRow(inv)).toMatchObject({ grandTotal: 4130, discountTotal: 0, amountPaid: 500, amountDue: 3630, status: 'partially_paid' });
    expect(await accountRow(s)).toMatchObject({ balance: 3630, totalPaid: 500 });
    await books(s);
  });

  it('the payment is listed under an invoice it only discounted', async () => {
    const s = await newStudent();
    const discounted = await issuedInvoice(s);
    const paid = await issuedInvoice(s);
    const p = await payments.recordManualPayment(SCHOOL, {
      amount: 1000, gateway: 'cash', idempotencyKey: randomUUID(),
      applications: [
        { invoiceId: discounted, amount: 0, discounts: [{ lineItemId: 'lab', amount: 200 }], discountReason: 'Lab closed a week' },
        { invoiceId: paid, amount: 1000 },
      ],
    } as any, principal);
    const listed = await payments.listByInvoice(SCHOOL, discounted, principal);
    expect(listed.map(x => x.id)).toEqual([p.id]);
    expect(listed[0].discounts?.[0]).toMatchObject({ invoiceId: discounted, lineItemId: 'lab' });
    await books(s);
  });

  it('a refund after a discount returns money only; the discount stays', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s);
    const p = await payments.recordManualPayment(SCHOOL, labDiscount(inv, 1000), principal);
    await payments.refund(SCHOOL, p.id, { amount: 1000, reason: 'Paid twice by mistake', idempotencyKey: randomUUID() } as any, principal);
    expect(await invoiceRow(inv)).toMatchObject({ grandTotal: 3565, amountPaid: 0, amountDue: 3565, status: 'issued' });
    expect(await accountRow(s)).toMatchObject({ balance: 3565 });
    await books(s);
  });
});
