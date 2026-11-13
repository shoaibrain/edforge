/**
 * Concessions policy (owner, 2026-11-13) — anything that lowers what a family
 * owes without cash needs a Principal or TenantAdmin. Real services against a
 * local DynamoDB; the books are checked independently with `assertBooks`.
 *
 * Run: npm run test:integration -- finance-concessions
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
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import { assertBooks } from './finance-books';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-concessions-${Date.now()}`;
const TIME_ZONE = 'Asia/Kathmandu';
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111111c5';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222222c5';

const as = (userId: string) =>
  ({ tenantId: TENANT, userId, email: `${userId}@example.test`, role: 'TenantUser', jwtToken: 'test-jwt', schoolId: SCHOOL }) as any;
const principal = as('principal-1');
const accountant = as('accountant-1');
const SCHOOL_ROLES: Record<string, string[]> = { 'principal-1': ['Principal'], 'accountant-1': ['Accountant'] };

describe('finance concessions need an approver (real local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let accounts: StudentAccountsService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let studentSeq = 0;
  let invoiceSeq = 0;

  async function newStudent() {
    const n = ++studentSeq;
    const studentId = `cccccccc-3333-4333-8333-c5${String(n).padStart(10, '0')}`;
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

  async function issuedInvoice(student: Student, amount: number): Promise<string> {
    const n = ++invoiceSeq;
    const draft = createInvoiceEntity(
      TENANT,
      SCHOOL,
      {
        invoiceNumber: `INV-CN-${String(n).padStart(4, '0')}`,
        studentAccountId: student.accountId,
        studentId: student.studentId,
        studentName: 'Concession Student',
        schoolName: 'Concession School',
        academicYear: '2083',
        lineItems: [
          { id: 'li-1', feeStructureId: 'fs-1', description: 'Tuition', amount, quantity: 1, discount: 0, taxRate: 0, taxAmount: 0, total: amount } as any,
        ],
        subtotal: amount,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: amount,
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
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    let receipt = 0;
    const sequence = {
      nextInvoiceNumber: jest.fn(),
      nextReceiptNumber: jest.fn(async () => `RCP-CN-${String(++receipt).padStart(4, '0')}`),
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
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  it('an Accountant cannot cancel an overdue invoice to get round the write-off rule; a Principal can', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s, 3000);
    await invoices.update(SCHOOL, inv, { status: 'overdue' } as any, accountant);

    await expect(
      invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Family cannot pay' } as any, accountant),
    ).rejects.toMatchObject({ status: 403, response: { code: 'APPROVER_REQUIRED', params: { action: 'cancel_overdue' } } });
    expect((await invoiceRow(inv)).status).toBe('overdue');
    expect((await accountRow(s)).balance).toBe(3000);
    await books(s);

    await invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Family cannot pay' } as any, principal);
    expect((await invoiceRow(inv)).status).toBe('cancelled');
    expect((await accountRow(s)).balance).toBe(0);
    await books(s);
  });

  it('an Accountant cannot write off an overdue invoice either', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s, 1200);
    await invoices.update(SCHOOL, inv, { status: 'overdue' } as any, accountant);
    await expect(
      invoices.update(SCHOOL, inv, { status: 'written_off', reason: 'Bad debt' } as any, accountant),
    ).rejects.toMatchObject({ status: 403, response: { code: 'APPROVER_REQUIRED', params: { action: 'write_off' } } });
    expect((await invoiceRow(inv)).status).toBe('overdue');
    await books(s);
  });

  it('an Accountant still cancels an issued, not-yet-due invoice', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s, 800);
    await invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Raised in error' } as any, accountant);
    expect((await invoiceRow(inv)).status).toBe('cancelled');
    await books(s);
  });

  it('after a write-off, an Accountant cannot void the payment on it; a Principal can, and the books hold', async () => {
    const s = await newStudent();
    const inv = await issuedInvoice(s, 4000);
    const p = await payments.recordManualPayment(
      SCHOOL,
      { gateway: 'cash', amount: 1500, idempotencyKey: randomUUID(), invoiceId: inv } as any,
      accountant,
    );
    await invoices.update(SCHOOL, inv, { status: 'written_off', reason: 'Family left the country' } as any, principal);
    expect((await accountRow(s)).balance).toBe(0);
    await books(s);

    await expect(payments.voidPayment(SCHOOL, p.id, 'cheque returned', accountant)).rejects.toMatchObject({
      status: 403,
      response: { code: 'APPROVER_REQUIRED', params: { action: 'reversal_on_written_off' } },
    });
    expect((await read(`PAYMENT#${SCHOOL}#${p.id}`)).status).toBe('completed');
    expect((await accountRow(s)).balance).toBe(0);
    await books(s);

    await payments.voidPayment(SCHOOL, p.id, 'cheque returned', principal);
    expect((await read(`PAYMENT#${SCHOOL}#${p.id}`)).status).toBe('cancelled');
    expect((await accountRow(s)).balance).toBe(0);
    await books(s);
  });
});
