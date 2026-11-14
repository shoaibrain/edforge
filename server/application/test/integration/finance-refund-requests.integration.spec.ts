/**
 * FIN-7.2 — a refund made from a refund request completes that request in the
 * refund's own transaction, and only refunds made for a request complete it
 * (#536). FIN-7.3 — with refund approval on, a refund above the threshold
 * needs such a request, approved by someone other than the requester and the
 * refunder. Real services against a local DynamoDB; the books are checked
 * independently with `assertBooks`.
 *
 * Run: npm run test:integration -- finance-refund-requests
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { RefundsService } from '../../microservices/finance/src/refunds/refunds.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { createInvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import { assertBooks } from './finance-books';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';
import { run as closeLegacyRequests, parseArgs as legacyArgs } from '../../../../scripts/operations/finance-close-legacy-refund-requests';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-refund-requests-${Date.now()}`;
const TIME_ZONE = 'Asia/Kathmandu';
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111111d7';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222222d7';

const as = (userId: string) =>
  ({ tenantId: TENANT, userId, email: `${userId}@example.test`, role: 'TenantUser', jwtToken: 'test-jwt', schoolId: SCHOOL }) as any;
const requester = as('accountant-1');
const approver = as('principal-1');
const refunder = as('accountant-2');
let approvalPolicy = { enabled: false, threshold: 0 };

describe('refunds made from refund requests (real local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let accounts: StudentAccountsService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let refunds: RefundsService;
  let studentSeq = 0;
  let invoiceSeq = 0;

  async function newStudent() {
    const n = ++studentSeq;
    const studentId = `cccccccc-3333-4333-8333-d7${String(n).padStart(10, '0')}`;
    const account = await accounts.getOrCreate(SCHOOL, studentId, `Student ${n}`, requester);
    return { studentId, accountId: account.accountId };
  }
  type Student = Awaited<ReturnType<typeof newStudent>>;

  const books = (s: Student) =>
    assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
  const read = async (entityKey: string) =>
    (await docClient.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey } }))).Item as any;
  const paymentRow = (id: string) => read(`PAYMENT#${SCHOOL}#${id}`);
  const requestRow = (id: string) => read(`REFUND#${SCHOOL}#${id}`);
  const accountRow = (s: Student) => read(`BILLING_ACCOUNT#${SCHOOL}#${s.studentId}`);

  async function paidInvoice(student: Student, amount: number) {
    const n = ++invoiceSeq;
    const draft = createInvoiceEntity(
      TENANT,
      SCHOOL,
      {
        invoiceNumber: `INV-RR-${String(n).padStart(4, '0')}`,
        studentAccountId: student.accountId,
        studentId: student.studentId,
        studentName: 'Refund Student',
        schoolName: 'Refund School',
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
      requester.userId,
    );
    await docClient.send(new PutCommand({ TableName: TABLE, Item: draft }));
    await invoices.issue(SCHOOL, draft.invoiceId, requester);
    const payment = await payments.recordManualPayment(
      SCHOOL,
      { gateway: 'cash', amount, idempotencyKey: randomUUID(), invoiceId: draft.invoiceId } as any,
      requester,
    );
    return { invoiceId: draft.invoiceId, paymentId: payment.id };
  }

  async function approvedRequest(target: { invoiceId: string; paymentId: string }, amount: number) {
    const request = await refunds.create(SCHOOL, { ...target, amount, reason: 'Overcharged' }, requester);
    await refunds.approve(SCHOOL, request.id, approver);
    return request.id;
  }

  const refundBody = (amount: number, refundRequestId?: string) =>
    ({ amount, reason: 'Overcharged', idempotencyKey: randomUUID(), refundRequestId }) as any;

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
      getStudentInfo: jest.fn(async (studentId: string) => ({ studentId, schoolId: SCHOOL })),
      getRefundApprovalPolicy: jest.fn(async () => approvalPolicy),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    let receipt = 0;
    const sequence = {
      nextInvoiceNumber: jest.fn(),
      nextReceiptNumber: jest.fn(async () => `RCP-RR-${String(++receipt).padStart(4, '0')}`),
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
    refunds = new RefundsService(ddb);
  });

  afterAll(async () => {
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  it('the refund completes its approved request in the same write; a second refund from it is refused', async () => {
    const s = await newStudent();
    const target = await paidInvoice(s, 4000);
    const requestId = await approvedRequest(target, 1500);
    await books(s);

    const refunded = await payments.refund(SCHOOL, target.paymentId, refundBody(1500, requestId), refunder);

    expect(refunded.refunds[0]).toMatchObject({ amount: 1500, refundRequestId: requestId });
    const req = await requestRow(requestId);
    expect(req).toMatchObject({ status: 'completed', paymentRefundId: refunded.refunds[0].id, updatedBy: refunder.userId });
    expect(req.gsi1sk).toMatch(/^REFUND#completed#/);
    expect(await paymentRow(target.paymentId)).toMatchObject({ status: 'partially_refunded' });
    expect((await accountRow(s)).balance).toBe(1500);
    await books(s);

    await expect(
      payments.refund(SCHOOL, target.paymentId, refundBody(1500, requestId), refunder),
    ).rejects.toMatchObject({ status: 409, response: { code: 'REFUND_REQUEST_NOT_APPROVED', params: { status: 'completed' } } });
    expect((await paymentRow(target.paymentId)).refunds).toHaveLength(1);
    expect((await accountRow(s)).balance).toBe(1500);
    await books(s);
  });

  it('#536 — one refund cannot complete two requests on the same payment', async () => {
    const s = await newStudent();
    const target = await paidInvoice(s, 4000);
    const first = await approvedRequest(target, 1000);
    const second = await approvedRequest(target, 1000);

    await payments.refund(SCHOOL, target.paymentId, refundBody(1000, first), refunder);
    expect((await requestRow(first)).status).toBe('completed');

    await refunds.process(SCHOOL, second, approver);
    await expect(refunds.complete(SCHOOL, second, approver)).rejects.toMatchObject({
      status: 400, response: { code: 'REFUND_REQUEST_PAYMENT_NOT_REFUNDED', params: { requested: 1000, refunded: 0 } },
    });
    expect((await requestRow(second)).status).toBe('processing');
    await books(s);
  });

  it('a refund made without the request is claimed by /complete, once: it cannot close a second request', async () => {
    const s = await newStudent();
    const target = await paidInvoice(s, 4000);
    const first = await approvedRequest(target, 2000);
    const second = await approvedRequest(target, 2000);

    const direct = await payments.refund(SCHOOL, target.paymentId, refundBody(2000), refunder);
    const versionAfterRefund = (await paymentRow(target.paymentId)).version;
    const done = await refunds.complete(SCHOOL, first, approver);

    expect(done).toMatchObject({ status: 'completed', paymentRefundId: direct.refunds[0].id });
    const pay = await paymentRow(target.paymentId);
    expect(pay.refunds[0].refundRequestId).toBe(first);
    expect(pay.version).toBe(versionAfterRefund + 1);
    await expect(refunds.complete(SCHOOL, second, approver)).rejects.toMatchObject({
      status: 400, response: { code: 'REFUND_REQUEST_PAYMENT_NOT_REFUNDED' },
    });
    expect((await requestRow(second)).status).toBe('approved');
    await books(s);
  });

  it('the legacy-close script closes a pre-7.2 request by claiming its direct refund; a re-run writes nothing', async () => {
    const s = await newStudent();
    const target = await paidInvoice(s, 4000);
    const requestId = await approvedRequest(target, 1500);
    await refunds.process(SCHOOL, requestId, approver);
    await payments.refund(SCHOOL, target.paymentId, refundBody(1500), refunder);
    const args = legacyArgs(['--table', TABLE, '--region', 'us-east-1', '--tenant', TENANT]);

    const dry = await closeLegacyRequests(docClient, args, () => undefined);
    expect(dry.counts.would_close).toBeGreaterThanOrEqual(1);
    expect((await requestRow(requestId)).status).toBe('processing');

    const applied = await closeLegacyRequests(docClient, { ...args, apply: true }, () => undefined);
    expect(applied.counts.closed).toBeGreaterThanOrEqual(1);
    const req = await requestRow(requestId);
    const pay = await paymentRow(target.paymentId);
    expect(req).toMatchObject({ status: 'completed', paymentRefundId: pay.refunds[0].id });
    expect(pay.refunds[0].refundRequestId).toBe(requestId);
    await books(s);

    const again = await closeLegacyRequests(docClient, { ...args, apply: true }, () => undefined);
    expect(again.plan.some(p => p.request.refundId === requestId)).toBe(false);
  });

  it('an approval whose money a direct refund already returned cannot be used to refund again', async () => {
    const s = await newStudent();
    const target = await paidInvoice(s, 4000);
    const requestId = await approvedRequest(target, 1000);
    await payments.refund(SCHOOL, target.paymentId, refundBody(1000), refunder);

    await expect(payments.refund(SCHOOL, target.paymentId, refundBody(1000, requestId), refunder)).rejects.toMatchObject({
      status: 409, response: { code: 'REFUND_REQUEST_ALREADY_REFUNDED' },
    });
    expect((await paymentRow(target.paymentId)).refunds).toHaveLength(1);
    expect((await accountRow(s)).balance).toBe(1000);
    await books(s);
  });

  it('two concurrent refunds from one request: exactly one commits, the books hold', async () => {
    const s = await newStudent();
    const target = await paidInvoice(s, 4000);
    const requestId = await approvedRequest(target, 1200);

    const results = await Promise.allSettled([
      payments.refund(SCHOOL, target.paymentId, refundBody(1200, requestId), refunder),
      payments.refund(SCHOOL, target.paymentId, refundBody(1200, requestId), refunder),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect([409]).toContain(r.reason?.status);
    }
    const pay = await paymentRow(target.paymentId);
    expect(pay.refunds).toHaveLength(1);
    expect((await requestRow(requestId)).paymentRefundId).toBe(pay.refunds[0].id);
    expect((await accountRow(s)).balance).toBe(1200);
    await books(s);
  });

  it('a request for another payment, or for less than the refund, is refused and nothing changes', async () => {
    const s = await newStudent();
    const a = await paidInvoice(s, 3000);
    const b = await paidInvoice(s, 3000);
    const forA = await approvedRequest(a, 500);

    await expect(payments.refund(SCHOOL, b.paymentId, refundBody(500, forA), refunder)).rejects.toMatchObject({
      status: 400, response: { code: 'REFUND_REQUEST_PAYMENT_MISMATCH' },
    });
    await expect(payments.refund(SCHOOL, a.paymentId, refundBody(600, forA), refunder)).rejects.toMatchObject({
      status: 400, response: { code: 'REFUND_REQUEST_AMOUNT_EXCEEDED', params: { approvedAmount: 500, refundAmount: 600 } },
    });
    expect((await requestRow(forA)).status).toBe('approved');
    expect((await paymentRow(a.paymentId)).status).toBe('completed');
    expect((await accountRow(s)).balance).toBe(0);
    await books(s);
  });

  describe('FIN-7.3 refund approval on, threshold 1,000', () => {
    beforeEach(() => { approvalPolicy = { enabled: true, threshold: 1000 }; });
    afterAll(() => { approvalPolicy = { enabled: false, threshold: 0 }; });

    it('500 passes; 1,500 without a request is refused; 1,500 from a request another user approved passes', async () => {
      const s = await newStudent();
      const target = await paidInvoice(s, 4000);

      await payments.refund(SCHOOL, target.paymentId, refundBody(500), refunder);
      expect((await accountRow(s)).balance).toBe(500);
      await books(s);

      await expect(payments.refund(SCHOOL, target.paymentId, refundBody(1500), refunder)).rejects.toMatchObject({
        status: 403,
        response: { code: 'REFUND_APPROVAL_REQUIRED', params: { amount: 1500, threshold: 1000, currency: 'NPR' } },
      });
      expect((await paymentRow(target.paymentId)).refunds).toHaveLength(1);
      expect((await accountRow(s)).balance).toBe(500);
      await books(s);

      const requestId = await approvedRequest(target, 1500);
      await payments.refund(SCHOOL, target.paymentId, refundBody(1500, requestId), refunder);
      expect((await requestRow(requestId)).status).toBe('completed');
      expect((await paymentRow(target.paymentId)).refunds).toHaveLength(2);
      expect((await accountRow(s)).balance).toBe(2000);
      await books(s);
    });

    it('review HIGH-1 — 600 then 600 on one payment: the second is refused', async () => {
      const s = await newStudent();
      const target = await paidInvoice(s, 4000);

      await payments.refund(SCHOOL, target.paymentId, refundBody(600), refunder);
      await expect(payments.refund(SCHOOL, target.paymentId, refundBody(600), refunder)).rejects.toMatchObject({
        status: 403,
        response: { code: 'REFUND_APPROVAL_REQUIRED', params: { amount: 600, threshold: 1000, refundedWithoutRequest: 600 } },
      });
      expect((await paymentRow(target.paymentId)).refunds).toHaveLength(1);
      expect((await accountRow(s)).balance).toBe(600);
      await books(s);
    });

    it('the approver cannot make the refund; the requester can', async () => {
      const s = await newStudent();
      const target = await paidInvoice(s, 3000);
      const requestId = await approvedRequest(target, 2000);

      await expect(payments.refund(SCHOOL, target.paymentId, refundBody(2000, requestId), approver)).rejects.toMatchObject({
        status: 403, response: { code: 'SELF_APPROVAL', params: { conflict: 'refunder' } },
      });
      expect((await requestRow(requestId)).status).toBe('approved');
      await books(s);

      await payments.refund(SCHOOL, target.paymentId, refundBody(2000, requestId), requester);
      expect((await requestRow(requestId)).status).toBe('completed');
      await books(s);
    });

    it('rollback: with the setting off again, 1,500 without a request passes', async () => {
      approvalPolicy = { enabled: false, threshold: 1000 };
      const s = await newStudent();
      const target = await paidInvoice(s, 4000);
      await payments.refund(SCHOOL, target.paymentId, refundBody(1500), refunder);
      expect((await accountRow(s)).balance).toBe(1500);
      await books(s);
    });
  });
});
