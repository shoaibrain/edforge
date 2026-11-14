/**
 * FIN-4.x — every money change writes its audit row in the SAME transaction
 * (D-12). Real services against a local DynamoDB; the books are checked
 * independently with `assertBooks`.
 *
 * Run: npm run test:integration -- finance-ledger-audit
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { RefundsService } from '../../microservices/finance/src/refunds/refunds.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { DiscountRulesService } from '../../microservices/finance/src/discount-rules/discount-rules.service';
import { LedgerAuditService } from '../../microservices/finance/src/audit/ledger-audit.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { createInvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { createPaymentEntity } from '../../microservices/finance/src/common/entities/payment.entity';
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import { assertBooks } from './finance-books';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-ledger-audit-${Date.now()}`;
const TIME_ZONE = 'Asia/Kathmandu';
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111111a4';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222222a4';

const ctx = {
  tenantId: TENANT,
  userId: 'operator-1',
  email: 'ops@example.com',
  role: 'TenantAdmin',
  jwtToken: 'test-jwt',
  schoolId: SCHOOL,
} as any;

describe('finance ledger audit rows (real local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let accounts: StudentAccountsService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let refundRequests: RefundsService;
  let fees: FeeStructuresService;
  let discounts: DiscountRulesService;
  let auditQuery: LedgerAuditService;
  let studentSeq = 0;
  let invoiceSeq = 0;

  async function rows(prefix: string): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    let key: Record<string, any> | undefined;
    do {
      const res = await docClient.send(
        new QueryCommand({
          TableName: TABLE,
          KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
          ExpressionAttributeValues: { ':t': TENANT, ':p': prefix },
          ExclusiveStartKey: key,
        }),
      );
      out.push(...(res.Items ?? []));
      key = res.LastEvaluatedKey;
    } while (key);
    return out;
  }

  const auditRows = (subjectType: string, subjectId: string) => rows(`AUDIT#FIN#${subjectType}#${subjectId}#`);
  const allAuditRows = () => rows('AUDIT#FIN#');

  async function newStudent() {
    const n = ++studentSeq;
    const studentId = `cccccccc-3333-4333-8333-a4${String(n).padStart(10, '0')}`;
    const account = await accounts.getOrCreate(SCHOOL, studentId, `Student ${n}`, ctx);
    return { studentId, accountId: account.accountId };
  }
  type Student = Awaited<ReturnType<typeof newStudent>>;

  const books = (s: Student) =>
    assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });

  async function draftInvoice(student: Student, amount: number): Promise<string> {
    const n = ++invoiceSeq;
    const draft = createInvoiceEntity(
      TENANT,
      SCHOOL,
      {
        invoiceNumber: `INV-LA-${String(n).padStart(4, '0')}`,
        studentAccountId: student.accountId,
        studentId: student.studentId,
        studentName: 'Audit Student',
        schoolName: 'Audit School',
        academicYear: '2083',
        lineItems: [
          { id: 'li-1', feeStructureId: 'fs-1', description: 'Stationery kit', amount, quantity: 1, discount: 0, taxRate: 0, taxAmount: 0, total: amount } as any,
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
      ctx.userId,
    );
    await docClient.send(new PutCommand({ TableName: TABLE, Item: draft }));
    return draft.invoiceId;
  }

  async function issuedInvoice(student: Student, amount: number): Promise<string> {
    const id = await draftInvoice(student, amount);
    await invoices.issue(SCHOOL, id, ctx);
    return id;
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

    const identity = financeIdentityStub({ getTenantTimezone: jest.fn().mockResolvedValue(TIME_ZONE) });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    let receipt = 0;
    const sequence = {
      nextInvoiceNumber: jest.fn(),
      nextReceiptNumber: jest.fn(async () => `RCP-LA-${String(++receipt).padStart(4, '0')}`),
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
    refundRequests = new RefundsService(ddb);
    fees = new FeeStructuresService(
      ddb,
      events,
      { ...identity, validateSchoolExists: jest.fn().mockResolvedValue(true), getSchoolDetails: jest.fn().mockResolvedValue(null) },
    );
    discounts = new DiscountRulesService(ddb, events);
    auditQuery = new LedgerAuditService(ddb);
  });

  afterAll(async () => {
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  describe('FIN-4.1 single-invoice payment', () => {
    it('writes one audit row with the payment, carrying actor, amount and the ids it touched', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 4000);
      const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 1500 } as any, ctx);

      const audit = await auditRows('PAYMENT', p.id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        entityType: 'FINANCE_AUDIT',
        action: 'payment.recorded',
        actorId: 'operator-1',
        actorRole: 'TenantAdmin',
        schoolId: SCHOOL,
        studentId: s.studentId,
        amount: 1500,
        refs: expect.objectContaining({ invoiceIds: [inv] }),
      });
      expect(audit[0].refs.ledgerEntryIds).toHaveLength(1);
      expect(audit[0].gsi2sk).toMatch(/^FINANCE_AUDIT#/);
      await books(s);
    });

    it('a cancelled transaction writes neither the payment nor its audit row', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 1000);
      const before = (await allAuditRows()).length;
      const spy = jest.spyOn(invoices, 'buildApplyPaymentTransactItem').mockImplementationOnce((invoice: any) => ({
        item: {
          Update: {
            TableName: TABLE,
            Key: { tenantId: TENANT, entityKey: invoice.entityKey },
            UpdateExpression: 'SET #n = :n',
            ConditionExpression: 'attribute_not_exists(entityKey)',
            ExpressionAttributeNames: { '#n': 'notes' },
            ExpressionAttributeValues: { ':n': 'forced' },
          },
        },
      }) as any);

      await expect(
        payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 400 } as any, ctx),
      ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'CONCURRENT_UPDATE' }) });
      spy.mockRestore();

      expect((await allAuditRows()).length).toBe(before);
      expect((await rows(`PAYMENT#${SCHOOL}#`)).filter(r => r.studentId === s.studentId)).toHaveLength(0);
      await books(s);
    });
  });

  describe('FIN-4.2 multi-target payment', () => {
    it('writes one audit row per student, each with that student\'s share, in the payment transaction', async () => {
      const a = await newStudent();
      const b = await newStudent();
      const invA = await issuedInvoice(a, 1000);
      const invB = await issuedInvoice(b, 2000);
      const p = await payments.recordManualPayment(
        SCHOOL,
        {
          gateway: 'cash',
          amount: 2500,
          idempotencyKey: 'a4a4a4a4-0000-4000-8000-000000000042',
          applications: [{ invoiceId: invA, amount: 1000 }, { invoiceId: invB, amount: 1500 }],
        } as any,
        ctx,
      );

      const audit = await auditRows('PAYMENT', p.id);
      expect(audit).toHaveLength(2);
      const byStudent = Object.fromEntries(audit.map(r => [r.studentId, r]));
      expect(byStudent[a.studentId]).toMatchObject({ amount: 1000, refs: expect.objectContaining({ invoiceIds: [invA] }) });
      expect(byStudent[b.studentId]).toMatchObject({ amount: 1500, refs: expect.objectContaining({ invoiceIds: [invB] }) });
      await books(a);
      await books(b);
    });
  });

  describe('FIN-4.3 void and refund', () => {
    it('a void writes its audit row with the reason, in the void transaction', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 900);
      const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 900 } as any, ctx);
      await payments.voidPayment(SCHOOL, p.id, 'cheque returned', ctx);

      const audit = await auditRows('PAYMENT', p.id);
      expect(audit.map(r => r.action).sort()).toEqual(['payment.recorded', 'payment.voided']);
      expect(audit.find(r => r.action === 'payment.voided')).toMatchObject({
        reason: 'cheque returned',
        amount: 900,
        studentId: s.studentId,
        before: { status: 'completed' },
        after: { status: 'cancelled' },
      });
      await books(s);
    });

    it('the row records the school role the change was made under and the request correlation id', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 700);
      const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 700 } as any, ctx);
      const accountant = { ...ctx, role: 'TenantUser', schoolRole: 'Accountant', correlationId: 'corr-void-1' };
      await payments.voidPayment(SCHOOL, p.id, 'wrong student', accountant);

      const voided = (await auditRows('PAYMENT', p.id)).find(r => r.action === 'payment.voided');
      expect(voided).toMatchObject({ actorRole: 'TenantUser', actorSchoolRole: 'Accountant', correlationId: 'corr-void-1' });
      const page = await auditQuery.list(SCHOOL, { entityType: 'PAYMENT', entityId: p.id } as any, ctx);
      expect(page.items.find(e => e.action === 'payment.voided')).toMatchObject({ actorSchoolRole: 'Accountant', correlationId: 'corr-void-1' });
      await books(s);
    });

    it('a refund writes its audit row with the refund id and reason, in the refund transaction', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 1000);
      const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 1000 } as any, ctx);
      await payments.refund(SCHOOL, p.id, { amount: 400, reason: 'Overpaid by mistake, partial return', idempotencyKey: randomUUID() }, ctx);

      const refunded = (await auditRows('PAYMENT', p.id)).filter(r => r.action === 'payment.refunded');
      expect(refunded).toHaveLength(1);
      expect(refunded[0]).toMatchObject({
        amount: 400,
        reason: 'Overpaid by mistake, partial return',
        after: { status: 'partially_refunded' },
      });
      expect(refunded[0].refs.refundId).toEqual(expect.any(String));
      await books(s);
    });
  });

  describe('FIN-4.1 review fix: a gateway-confirmed payment writes its audit row', () => {
    it('completing a pending online payment writes payment.completed in the completion transaction', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 4000);
      const pending = createPaymentEntity(
        TENANT,
        SCHOOL,
        {
          invoiceId: inv,
          studentAccountId: s.accountId,
          studentId: s.studentId,
          amount: 4000,
          currency: 'NPR',
          gateway: 'esewa',
          gatewaySessionId: 'session-audit-1',
          paidBy: 'parent-1',
        } as any,
        'parent-1',
      );
      await docClient.send(new PutCommand({ TableName: TABLE, Item: pending }));

      // No gateway adapter is registered today; drive the shared completion step directly.
      await (payments as any).completePayment(pending, 'GW-TXN-1', ctx);

      const audit = await auditRows('PAYMENT', pending.paymentId);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        action: 'payment.completed',
        amount: 4000,
        studentId: s.studentId,
        refs: expect.objectContaining({ invoiceIds: [inv], gatewayTransactionId: 'GW-TXN-1' }),
        before: { status: 'pending' },
        after: { status: 'completed', gateway: 'esewa' },
      });
      await books(s);
    });
  });

  describe('FIN-4.3 review fix: a 20-student reversal fits one transaction', () => {
    // Worst case from the Sprint 4 review: every leg's invoice was part-paid,
    // then written off, so each leg adds an extra ledger entry on reversal.
    async function twentyLegPaymentOnWrittenOffInvoices() {
      const legs: { student: Student; invoiceId: string }[] = [];
      for (let i = 0; i < 20; i++) {
        const student = await newStudent();
        legs.push({ student, invoiceId: await issuedInvoice(student, 1000) });
      }
      const p = await payments.recordManualPayment(
        SCHOOL,
        {
          gateway: 'cash',
          amount: 20 * 400,
          idempotencyKey: randomUUID(),
          applications: legs.map(l => ({ invoiceId: l.invoiceId, amount: 400 })),
        } as any,
        ctx,
      );
      for (const l of legs) {
        await invoices.update(SCHOOL, l.invoiceId, { status: 'overdue' } as any, ctx);
        await invoices.update(SCHOOL, l.invoiceId, { status: 'written_off', reason: 'Uncollectable' } as any, ctx);
      }
      return { p, legs };
    }

    function countTransactItems(): { max: () => number; restore: () => void } {
      const ddb = (payments as any).dynamoDBClient;
      const sizes: number[] = [];
      const original = ddb.transactWrite.bind(ddb);
      const spy = jest.spyOn(ddb, 'transactWrite').mockImplementation(async (c: any, items: any) => {
        sizes.push(items.length);
        return original(c, items);
      });
      return { max: () => Math.max(...sizes), restore: () => spy.mockRestore() };
    }

    it('voiding it writes one audit row with every share, within 100 items, and the books hold', async () => {
      const { p, legs } = await twentyLegPaymentOnWrittenOffInvoices();
      const counter = countTransactItems();
      try {
        await payments.voidPayment(SCHOOL, p.id, 'cheque returned', ctx);
        expect(counter.max()).toBeLessThanOrEqual(100);
      } finally {
        counter.restore();
      }
      const voided = (await auditRows('PAYMENT', p.id)).filter(r => r.action === 'payment.voided');
      expect(voided).toHaveLength(1);
      expect(voided[0].amount).toBe(8000);
      expect(voided[0].studentId).toBeUndefined();
      expect(voided[0].refs.studentIds).toHaveLength(20);
      expect(voided[0].after.shares).toHaveLength(20);
      for (const l of legs) await books(l.student);
    });

    it('refunding it with its idempotency key writes one audit row, within 100 items, and the books hold', async () => {
      const { p, legs } = await twentyLegPaymentOnWrittenOffInvoices();
      const counter = countTransactItems();
      try {
        await payments.refund(SCHOOL, p.id, { amount: 8000, reason: 'Family withdrew all students', idempotencyKey: randomUUID() }, ctx);
        expect(counter.max()).toBeLessThanOrEqual(100);
      } finally {
        counter.restore();
      }
      const refunded = (await auditRows('PAYMENT', p.id)).filter(r => r.action === 'payment.refunded');
      expect(refunded).toHaveLength(1);
      expect(refunded[0]).toMatchObject({ amount: 8000, reason: 'Family withdrew all students' });
      expect(refunded[0].after.shares).toHaveLength(20);
      for (const l of legs) await books(l.student);
    });
  });

  describe('FIN-4.4 issue, cancel and write-off', () => {
    it('issuing writes invoice.issued with the debit; cancelling a posted invoice writes invoice.cancelled', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 3000);
      await invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Duplicate invoice' } as any, ctx);

      const audit = await auditRows('INVOICE', inv);
      expect(audit.map(r => r.action)).toEqual(['invoice.issued', 'invoice.cancelled']);
      expect(audit[0]).toMatchObject({ amount: 3000, after: { status: 'issued' } });
      expect(audit[1]).toMatchObject({
        reason: 'Duplicate invoice',
        amount: 3000,
        before: { status: 'issued' },
        after: { status: 'cancelled', ledgerReversed: true },
      });
      await books(s);
    });

    it('a write-off from overdue writes invoice.written_off', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 1500);
      await invoices.update(SCHOOL, inv, { status: 'overdue' } as any, ctx);
      await invoices.update(SCHOOL, inv, { status: 'written_off', reason: 'Unrecoverable' } as any, ctx);

      const actions = (await auditRows('INVOICE', inv)).map(r => r.action);
      expect(actions).toEqual(['invoice.issued', 'invoice.written_off']);
      await books(s);
    });

    it('cancelling a draft (no money moved) writes no audit row', async () => {
      const s = await newStudent();
      const inv = await draftInvoice(s, 700);
      await invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Raised in error' } as any, ctx);
      expect(await auditRows('INVOICE', inv)).toHaveLength(0);
    });
  });

  describe('FIN-4.5 opening balance', () => {
    it('set and revise each write an audit row with the delta, in the ledger transaction', async () => {
      const s = await newStudent();
      await accounts.setOpeningBalance(SCHOOL, s.accountId, 4000, '2026-04-12', 'Carry-forward', ctx);
      await accounts.setOpeningBalance(SCHOOL, s.accountId, 3500, '2026-04-12', 'Corrected', ctx);
      await accounts.setOpeningBalance(SCHOOL, s.accountId, 3500, '2026-04-13', 'Date only', ctx);

      const audit = await auditRows('BILLING_ACCOUNT', s.accountId);
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({
        action: 'opening_balance.set',
        studentId: s.studentId,
        actorId: ctx.userId,
        reason: 'Carry-forward',
        amount: 4000,
        before: { openingBalance: null },
        after: { openingBalance: 4000 },
      });
      expect(audit[1]).toMatchObject({
        action: 'opening_balance.revised',
        reason: 'Corrected',
        amount: -500,
        before: { openingBalance: 4000 },
        after: { openingBalance: 3500 },
      });
      const ledger = await rows(`LEDGER#${s.accountId}#`);
      expect(audit.flatMap(r => r.refs.ledgerEntryIds).sort()).toEqual(ledger.map(e => e.entryId).sort());
      await books(s);
    });
  });

  describe('FIN-4.6 refund requests, fee structures and discount rules', () => {
    it('each refund-request step writes its row with the stored request, and returns the updated request', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 2000);
      const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 2000 } as any, ctx);

      const req = await refundRequests.create(SCHOOL, { paymentId: p.id, invoiceId: inv, amount: 500, reason: 'Fee waived after payment' }, ctx);
      const approved = await refundRequests.approve(SCHOOL, req.id, { ...ctx, userId: 'approver-1' }, 'Principal approved');
      expect(approved.status).toBe('approved');
      await refundRequests.process(SCHOOL, req.id, ctx);
      // FIN-7.2 — the refund made from the request completes it in the same write.
      await payments.refund(
        SCHOOL, p.id, { amount: 500, reason: 'Fee waived after payment', idempotencyKey: randomUUID(), refundRequestId: req.id }, ctx,
      );
      expect((await refundRequests.get(SCHOOL, req.id, ctx)).status).toBe('completed');

      const audit = await auditRows('REFUND_REQUEST', req.id);
      expect(audit.map(r => r.action)).toEqual([
        'refund_request.created',
        'refund_request.approved',
        'refund_request.processing',
        'refund_request.completed',
      ]);
      expect(audit[0]).toMatchObject({ studentId: s.studentId, amount: 500, reason: 'Fee waived after payment', refs: { paymentId: p.id, invoiceId: inv } });
      expect(audit[1]).toMatchObject({ reason: 'Principal approved', before: { status: 'pending_approval' }, after: { status: 'approved' } });
      await books(s);
    });

    it('a version conflict on a step writes neither the step nor its row', async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 800);
      const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 800 } as any, ctx);
      const req = await refundRequests.create(SCHOOL, { paymentId: p.id, invoiceId: inv, amount: 100, reason: 'Duplicate charge' }, ctx);
      const stale = await (refundRequests as any).getExistingEntity(docClient, TENANT, SCHOOL, req.id);
      await refundRequests.reject(SCHOOL, req.id, 'Not eligible', ctx);

      await expect(
        (refundRequests as any).applyTransition(docClient, ctx, SCHOOL, stale, 'approved'),
      ).rejects.toMatchObject({ status: 409 });
      expect((await auditRows('REFUND_REQUEST', req.id)).map(r => r.action)).toEqual([
        'refund_request.created',
        'refund_request.rejected',
      ]);
    });

    it('a fee structure create, financial versioning, in-place edit and delete each write a row', async () => {
      const fee = await fees.create(
        SCHOOL,
        { name: 'Lab fee', feeType: 'lab', amount: 1200, currency: 'NPR', frequency: 'monthly', gradeLevels: [], academicYear: '2083' } as any,
        ctx,
      );
      const v2 = await fees.update(SCHOOL, fee.id, { amount: 1350, reason: 'Supplier price rise' } as any, ctx);
      const renamed = await fees.update(
        SCHOOL,
        v2.id,
        { name: 'Science lab fee', description: 'Science lab consumables' } as any,
        ctx,
      );
      expect(renamed).toMatchObject({ name: 'Science lab fee', description: 'Science lab consumables', amount: 1350 });
      await fees.delete(SCHOOL, v2.id, ctx);

      expect((await auditRows('FEE_STRUCTURE', fee.id)).map(r => [r.action, r.amount])).toEqual([
        ['fee_structure.created', 1200],
        ['fee_structure.versioned', 1350],
      ]);
      const versioned = (await auditRows('FEE_STRUCTURE', fee.id))[1];
      expect(versioned).toMatchObject({
        reason: 'Supplier price rise',
        refs: { newFeeStructureId: v2.id },
        before: { version: 1, amount: 1200 },
        after: { version: 2, amount: 1350 },
      });
      expect((await auditRows('FEE_STRUCTURE', v2.id)).map(r => r.action)).toEqual([
        'fee_structure.updated',
        'fee_structure.deleted',
      ]);
    });

    it('a discount rule create, update and delete each write a row', async () => {
      const rule = await discounts.create(
        SCHOOL,
        { name: 'Sibling 10%', type: 'percentage', value: 10, condition: { type: 'sibling', minSiblings: 2 }, applicableFeeTypes: [], priority: 1 } as any,
        ctx,
      );
      const updated = await discounts.update(SCHOOL, rule.id, { description: 'Second child onward' } as any, ctx);
      expect(updated.description).toBe('Second child onward');
      const repriced = await discounts.update(SCHOOL, rule.id, { name: 'Sibling 15%', value: 15 } as any, ctx);
      expect(repriced).toMatchObject({ name: 'Sibling 15%', value: 15 });
      await discounts.delete(SCHOOL, rule.id, ctx);

      const audit = await auditRows('DISCOUNT_RULE', rule.id);
      expect(audit.map(r => r.action)).toEqual([
        'discount_rule.created',
        'discount_rule.updated',
        'discount_rule.updated',
        'discount_rule.deleted',
      ]);
      expect(audit[1]).toMatchObject({ before: { description: null }, after: { description: 'Second child onward' } });
      expect(audit[2]).toMatchObject({
        before: { name: 'Sibling 10%', value: 10 },
        after: { name: 'Sibling 15%', value: 15 },
      });
    });
  });

  describe('FIN-4.7 audit query (the Sprint 4 demo)', () => {
    it("lists a payment's history with actor, reason and amounts, pages it, and keeps it to the school", async () => {
      const s = await newStudent();
      const inv = await issuedInvoice(s, 3000);
      const p = await payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 3000 } as any, ctx);
      await payments.refund(SCHOOL, p.id, { amount: 1000, reason: 'Overcharged', idempotencyKey: randomUUID() }, ctx);
      await payments.refund(SCHOOL, p.id, { amount: 2000, reason: 'Family withdrew', idempotencyKey: randomUUID() }, ctx);

      const all = await auditQuery.list(SCHOOL, { entityType: 'PAYMENT', entityId: p.id }, ctx);
      expect(all.items.map(e => [e.action, e.amount, e.reason ?? null])).toEqual([
        ['payment.recorded', 3000, null],
        ['payment.refunded', 1000, 'Overcharged'],
        ['payment.refunded', 2000, 'Family withdrew'],
      ]);
      expect(all.items.every(e => e.actorId === ctx.userId && e.actorRole === 'TenantAdmin')).toBe(true);
      expect(all.items[0]).not.toHaveProperty('entityKey');

      const first = await auditQuery.list(SCHOOL, { entityType: 'PAYMENT', entityId: p.id, limit: 2 }, ctx);
      expect(first.items).toHaveLength(2);
      expect(first.hasMore).toBe(true);
      const rest = await auditQuery.list(SCHOOL, { entityType: 'PAYMENT', entityId: p.id, limit: 2, cursor: first.lastEvaluatedKey }, ctx);
      expect(rest.items.map(e => [e.action, e.amount])).toEqual([['payment.refunded', 2000]]);

      const invoiceTrail = await auditQuery.list(SCHOOL, { entityType: 'INVOICE', entityId: inv }, ctx);
      expect(invoiceTrail.items.map(e => e.action)).toEqual(['invoice.issued']);

      const OTHER = 'dddddddd-4444-4444-8444-4444444444a4';
      expect((await auditQuery.list(OTHER, { entityType: 'PAYMENT', entityId: p.id }, ctx)).items).toEqual([]);
      expect((await auditQuery.list(OTHER, {}, ctx)).items).toEqual([]);
      await books(s);
    });

    it("the school feed is newest first and holds only audit rows", async () => {
      const feed = await auditQuery.list(SCHOOL, { limit: 100 }, ctx);
      expect(feed.items.length).toBeGreaterThan(5);
      const times = feed.items.map(e => e.occurredAt);
      expect([...times].sort().reverse()).toEqual(times);
      expect(feed.items.every(e => e.schoolId === SCHOOL && typeof e.action === 'string')).toBe(true);
    });
  });
});
