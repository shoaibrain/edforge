/**
 * F-19 / FIN-1.12 — school X cannot preview or bill a student of school Y.
 *
 * The real InvoicesService and StudentAccountsService run against a local
 * DynamoDB; academics (through the identity stub) places one student at each
 * school, as it does in production, where it answers a lookup for school X
 * with a school-Y student.
 *
 *   npm run test:integration -- finance-student-school
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { CreditNotesService } from '../../microservices/finance/src/credit-notes/credit-notes.service';
import { financeAuditStub, financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-school-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111113';
const SCHOOL_X = 'bbbbbbbb-2222-4222-8222-22222222222a';
const SCHOOL_Y = 'bbbbbbbb-2222-4222-8222-22222222222b';
const STUDENT_X = 'cccccccc-3333-4333-8333-00000000000a';
const STUDENT_Y = 'cccccccc-3333-4333-8333-00000000000b';

const ctx = { tenantId: TENANT, userId: 'operator-1', email: 'ops@example.com', role: 'TenantAdmin', jwtToken: 'jwt' } as any;
const dto = (studentId: string) =>
  ({ studentId, feeStructureIds: ['fs-1'], academicYear: '2083', dueDate: '2026-12-15', billingPeriod: 'Mangsir' }) as any;

describe('F-19 another school\'s student (real local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let invoices: InvoicesService;

  const tenantRows = async () =>
    (
      await docClient.send(
        new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'tenantId = :t', ExpressionAttributeValues: { ':t': TENANT } }),
      )
    ).Items ?? [];

  beforeAll(async () => {
    rawClient = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    try {
      await rawClient.send(new ListTablesCommand({ Limit: 1 }));
    } catch (error) {
      throw new Error(`Local DynamoDB is not reachable at ${ENDPOINT}. See test/integration/jest.config.js. ${(error as Error).message}`);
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

    const schoolOf: Record<string, string> = { [STUDENT_X]: SCHOOL_X, [STUDENT_Y]: SCHOOL_Y };
    const identity = financeIdentityStub({
      getStudentInfo: jest.fn(async (studentId: string) => ({
        studentId,
        schoolId: schoolOf[studentId],
        firstName: 'Test',
        lastName: 'Student',
        gradeLevel: '5',
      })),
    });
    const fee = {
      feeStructureId: 'fs-1',
      name: 'Monthly Tuition',
      amount: 1000,
      quantity: 1,
      feeType: 'tuition',
      frequency: 'monthly',
      gradeLevels: [],
      taxRate: 0,
      taxType: 'none',
      version: 1,
    };
    let n = 0;
    const accounts = new StudentAccountsService(ddb, identity, financeAuditStub());
    accountsService = accounts;
    // How academics answers once FIN-1.15 is live: 404 (null here) for a
    // student asked about at a school they do not attend.
    const academicsAfterFin115 = financeIdentityStub({
      getStudentInfo: jest.fn(async (studentId: string, c: { schoolId?: string }) =>
        schoolOf[studentId] === c.schoolId
          ? { studentId, schoolId: schoolOf[studentId], firstName: 'Test', lastName: 'Student', gradeLevel: '5' }
          : null,
      ),
    });
    creditNotes = new CreditNotesService(ddb, financeEventsStub(), academicsAfterFin115);
    invoices = new InvoicesService(
      ddb,
      financeEventsStub(),
      identity,
      { getSettings: jest.fn().mockResolvedValue(null), getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
      { nextInvoiceNumber: jest.fn(async () => `INV-F19-${++n}`), nextReceiptNumber: jest.fn() } as any,
      { getByIds: jest.fn().mockResolvedValue([fee]), getFeeFamilies: jest.fn().mockResolvedValue(new Map()) } as any,
      accounts,
      { optimize: jest.fn(async (u: unknown) => u) } as any,
    );
  });

  let accountsService: StudentAccountsService;
  let creditNotes: CreditNotesService;

  afterAll(async () => {
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  it("school X's preview of a school-Y student is refused with STUDENT_NOT_IN_SCHOOL", async () => {
    await expect(invoices.previewInvoice(SCHOOL_X, dto(STUDENT_Y), ctx)).rejects.toMatchObject({
      response: { code: 'STUDENT_NOT_IN_SCHOOL' },
    });
  });

  it('school X cannot generate an invoice for a school-Y student, and nothing is written', async () => {
    const before = (await tenantRows()).length;
    await expect(invoices.generate(SCHOOL_X, dto(STUDENT_Y), ctx)).rejects.toMatchObject({
      response: { code: 'STUDENT_NOT_IN_SCHOOL' },
    });
    expect((await tenantRows()).length).toBe(before);
  });

  it('school X previews and bills its own student as before', async () => {
    await expect(invoices.previewInvoice(SCHOOL_X, dto(STUDENT_X), ctx)).resolves.toMatchObject({ blockers: [] });
    const invoice = await invoices.generate(SCHOOL_X, dto(STUDENT_X), ctx);
    expect(invoice).toMatchObject({ studentId: STUDENT_X });
  });

  it("a credit note for a school-Y student is refused at school X when academics answers 404, even with an account there (review B1)", async () => {
    await accountsService.getOrCreate(SCHOOL_X, STUDENT_Y, 'Test Student', ctx);
    const before = (await tenantRows()).length;
    await expect(
      creditNotes.create(
        SCHOOL_X,
        { studentId: STUDENT_Y, amount: 500, currency: 'NPR', type: 'adjustment', description: 'Fee correction' } as any,
        ctx,
      ),
    ).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_IN_SCHOOL' } });
    expect((await tenantRows()).length).toBe(before);
  });
});
