/**
 * Finance audit — characterization and invariant tests against a REAL local
 * DynamoDB. Companion to docs/finance/EDFORGE_FINANCE_MODULE_AUDIT.md.
 *
 * What this is. Each scenario drives the real InvoicesService,
 * PaymentsService, StudentAccountsService and StatementsService (only the
 * credential hop, identity and events are stubbed), then checks the books
 * with arithmetic that is INDEPENDENT of the code under audit: figures are
 * re-derived here from the raw rows, in integer paisa.
 *
 * Two kinds of test:
 *   - `it(...)`          pins behaviour the audit found correct, or records
 *                        current behaviour whose rightness is a policy call.
 *   - `it.failing(...)`  states the behaviour the audit expects and currently
 *                        does NOT get. Each is a minimal reproduction of a
 *                        numbered finding (F-xx). When the finding is fixed
 *                        the test starts passing, `it.failing` turns red, and
 *                        the marker is removed.
 *
 * Run (see ./jest.config.js for starting a local DynamoDB):
 *   cd server/application
 *   NODE_OPTIONS=--experimental-vm-modules LOCALSTACK_ENDPOINT=http://localhost:8000 \
 *     npx jest --config test/integration/jest.config.js finance-audit-characterization
 */

import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { recordManualPaymentSchema, createRefundSchema } from '@aibrains/shared-types';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { StatementsService } from '../../microservices/finance/src/statements/statements.service';
import { CreditNotesService } from '../../microservices/finance/src/credit-notes/credit-notes.service';
import { createCreditNoteEntity } from '../../microservices/finance/src/common/entities/credit-note.entity';
import { reconcile } from '../../../lib/finance-reconciliation/reconcile';
import { PaymentSweepService } from '../../microservices/finance/src/common/services/payment-sweep.service';
import { createPaymentEntity } from '../../microservices/finance/src/common/entities/payment.entity';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';
import { createInvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { localIsoDate } from '@app/common-utils';
import { assertBooks, booksFigures, checkBooks, paisa, type BooksRows } from './finance-books';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-audit-${Date.now()}`;
const TIME_ZONE = 'Asia/Kathmandu';

const TENANT = 'aaaaaaaa-1111-4111-8111-111111111111';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222222';

const ctx = {
  tenantId: TENANT,
  userId: 'operator-1',
  email: 'ops@example.com',
  role: 'TenantAdmin',
  jwtToken: 'test-jwt',
  schoolId: SCHOOL,
} as any;


describe('finance audit characterization (real local DynamoDB)', () => {
  let rawClient: DynamoDBClient;
  let docClient: DynamoDBDocumentClient;
  let accounts: StudentAccountsService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let statements: StatementsService;
  let creditNotes: CreditNotesService;
  let sweep: PaymentSweepService;

  let studentSeq = 0;
  let invoiceSeq = 0;

  async function getRow(entityKey: string): Promise<Record<string, any>> {
    const res = await docClient.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey } }));
    if (!res.Item) throw new Error(`row ${entityKey} not found`);
    return res.Item;
  }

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

  /** A fresh student with an empty billing account. */
  async function newStudent() {
    const n = ++studentSeq;
    const studentId = `cccccccc-3333-4333-8333-${String(n).padStart(12, '0')}`;
    const account = await accounts.getOrCreate(SCHOOL, studentId, `Student ${n}`, ctx);
    const accountKey = EntityKeyBuilder.billingAccount(SCHOOL, studentId);
    return {
      studentId,
      accountId: account.accountId,
      account: () => getRow(accountKey),
      ledger: () => rows(`LEDGER#${account.accountId}#`),
      invoices: async () => (await rows(`INVOICE#${SCHOOL}#`)).filter(i => i.studentId === studentId),
    };
  }
  type Student = Awaited<ReturnType<typeof newStudent>>;

  /** Saves a draft with the entity factory, then issues it through the service (one transaction). */
  async function issueInvoice(student: Student, amount: number): Promise<string> {
    const n = ++invoiceSeq;
    const draft = createInvoiceEntity(
      TENANT,
      SCHOOL,
      {
        invoiceNumber: `INV-AUD-${String(n).padStart(4, '0')}`,
        studentAccountId: student.accountId,
        studentId: student.studentId,
        studentName: 'Audit Student',
        schoolName: 'Audit School',
        academicYear: '2083',
        lineItems: [
          {
            id: 'li-1',
            feeStructureId: 'fs-1',
            description: 'Stationery kit',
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
        issuedDate: localIsoDate(TIME_ZONE),
        status: 'draft',
        currency: 'NPR',
      },
      ctx.userId,
    );
    await docClient.send(new PutCommand({ TableName: TABLE, Item: draft }));
    await invoices.issue(SCHOOL, draft.invoiceId, ctx);
    return draft.invoiceId;
  }

  const invoiceRow = (invoiceId: string) => getRow(EntityKeyBuilder.invoice(SCHOOL, invoiceId));
  const reconcileStudent = async (s: Student) =>
    reconcile([(await s.account()) as any], (await s.invoices()) as any, (await s.ledger()) as any, []);
  const pay = (invoiceId: string, amount: number, extra: Record<string, unknown> = {}) =>
    payments.recordManualPayment(SCHOOL, { invoiceId, gateway: 'cash', amount, ...extra } as any, ctx);

  /**
   * The books, re-derived from raw rows. Independent of the services: it reads
   * the table and adds up.
   *
   *   ledgerVsBalance     Σ(ledger debit − credit) − account.balance
   *   documentsVsBalance  Σ amountDue(live posted invoices) + opening remaining − account.balance
   *
   * Both are 0 paisa when the account balance is explained by its ledger and
   * by the documents a family can actually be asked to pay.
   */
  async function books(student: Student) {
    const rows = {
      account: (await student.account()) as BooksRows['account'],
      ledger: (await student.ledger()) as unknown as BooksRows['ledger'],
      invoices: (await student.invoices()) as unknown as BooksRows['invoices'],
    };
    const f = booksFigures(rows);
    return {
      balance: f.balance,
      rawBalance: rows.account.balance,
      totalPaid: f.totalPaid,
      ledgerVsBalance: f.ledgerSum - f.balance,
      documentsVsBalance: f.openInvoices + f.openingRemaining - f.balance,
      openingRemaining: f.openingRemaining,
      violations: checkBooks(rows).map((v) => v.invariant),
    };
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
      nextReceiptNumber: jest.fn(async () => `RCP-AUD-${String(++receipt).padStart(4, '0')}`),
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
    // A gateway that confirms every payment it is asked about.
    const gatewayRegistry = {
      hasAdapter: jest.fn().mockReturnValue(true),
      getAdapter: jest.fn().mockReturnValue({
        verifyPayment: jest.fn().mockResolvedValue({ success: true, status: 'completed', gatewayTransactionId: 'GW-TXN-1' }),
      }),
    } as any;
    const gatewayConfigs = { getEntity: jest.fn().mockResolvedValue({ isEnabled: true }) } as any;
    payments = new PaymentsService(ddb, events, sequence, invoices, accounts, gatewayRegistry, gatewayConfigs, identity, logo);
    sweep = new PaymentSweepService(ddb, gatewayRegistry, sequence, { getForJob: jest.fn().mockResolvedValue({}) } as any);
    statements = new StatementsService(ddb, accounts, identity, logo);
    creditNotes = new CreditNotesService(ddb, events, identity, invoices);
  });

  afterAll(async () => {
    try {
      await rawClient?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    rawClient?.destroy();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Behaviour the audit found correct. Keep these green.
  // ──────────────────────────────────────────────────────────────────────────
  describe('sound today', () => {
    it('issue, part-pay, pay off: receivable, invoice and ledger agree at every step', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      expect(await books(s)).toMatchObject({ balance: 400000, ledgerVsBalance: 0, documentsVsBalance: 0 });

      await pay(inv, 1500);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'partially_paid', amountPaid: 1500, amountDue: 2500 });
      expect(await books(s)).toMatchObject({ balance: 250000, totalPaid: 150000, ledgerVsBalance: 0, documentsVsBalance: 0 });

      await pay(inv, 2500);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'paid', amountPaid: 4000, amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 400000, ledgerVsBalance: 0, documentsVsBalance: 0 });
    });

    it('issuing for a student with no billing account creates it and posts the debit (FIN-2.15, F-15)', async () => {
      const studentId = 'cccccccc-3333-4333-8333-0000000f1215';
      const draft = createInvoiceEntity(
        TENANT,
        SCHOOL,
        {
          invoiceNumber: 'INV-AUD-F15',
          studentAccountId: 'not-yet-created',
          studentId,
          studentName: 'No Account Yet',
          schoolName: 'Audit School',
          academicYear: '2083',
          lineItems: [{ id: 'li-1', feeStructureId: 'fs-1', description: 'Admission', amount: 5000, quantity: 1, discount: 0, taxRate: 0, taxAmount: 0, total: 5000 } as any],
          subtotal: 5000,
          taxTotal: 0,
          discountTotal: 0,
          grandTotal: 5000,
          dueDate: '2026-12-15',
          issuedDate: localIsoDate(TIME_ZONE),
          status: 'draft',
          currency: 'NPR',
        },
        ctx.userId,
      );
      await docClient.send(new PutCommand({ TableName: TABLE, Item: draft }));

      await invoices.issue(SCHOOL, draft.invoiceId, ctx);

      const account = await getRow(EntityKeyBuilder.billingAccount(SCHOOL, studentId));
      expect(paisa(account.balance)).toBe(500000);
      const ledger = await rows(`LEDGER#${account.accountId}#`);
      expect(ledger).toEqual([expect.objectContaining({ entryType: 'invoice', debit: 5000, credit: 0 })]);
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId });
    });

    it('void puts the receivable back and takes the money out of totalPaid, with new rows only', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 900);
      const p = await pay(inv, 100);
      const before = (await s.ledger()).map(e => ({ ...e }));

      await payments.voidPayment(SCHOOL, p.id, 'keyed against the wrong student', ctx);

      expect(await invoiceRow(inv)).toMatchObject({ status: 'issued', amountPaid: 0, amountDue: 900 });
      expect(await books(s)).toMatchObject({ balance: 90000, totalPaid: 0, ledgerVsBalance: 0, documentsVsBalance: 0 });
      // Append-only: the two earlier entries are byte-identical, one was added.
      const after = await s.ledger();
      expect(after).toHaveLength(before.length + 1);
      for (const row of before) expect(after.find(e => e.entryId === row.entryId)).toEqual(row);
      // A voided payment is refused a second void: the money cannot come back twice.
      await expect(payments.voidPayment(SCHOOL, p.id, 'again', ctx)).rejects.toMatchObject({
        response: { code: 'PAYMENT_VOID_NOT_COMPLETED' },
      });
    });

    it('a part-paid invoice cannot be cancelled (F-18, FIN-2.22); after its payment is voided it can, and the books hold', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 3000);
      const p = await pay(inv, 1500);

      await expect(invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Raised in error' } as any, ctx)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: 'INVOICE_HAS_PAYMENTS' }),
      });
      expect(await invoiceRow(inv)).toMatchObject({ status: 'partially_paid', amountPaid: 1500, amountDue: 1500 });
      expect(await books(s)).toMatchObject({ balance: 150000, totalPaid: 150000, ledgerVsBalance: 0, documentsVsBalance: 0 });

      await payments.voidPayment(SCHOOL, p.id, 'cheque returned', ctx);
      await invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Raised in error' } as any, ctx);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'cancelled', amountPaid: 0, amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 0, ledgerVsBalance: 0, documentsVsBalance: 0 });
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
    });

    it('write-off (from overdue) removes exactly the unpaid receivable and counts nothing as paid', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 1500);
      await invoices.update(SCHOOL, inv, { status: 'overdue' } as any, ctx);
      await invoices.update(SCHOOL, inv, { status: 'written_off', reason: 'Unrecoverable' } as any, ctx);

      expect(await invoiceRow(inv)).toMatchObject({ status: 'written_off', amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 0, ledgerVsBalance: 0, documentsVsBalance: 0 });
      const writeOff = (await s.ledger()).find(e => e.entryType === 'write_off');
      expect(writeOff).toMatchObject({ debit: -1500, credit: 0 });
    });

    it('FIN-5.10: a part-paid invoice\'s remainder is written off; the money paid stays; a later void does not re-bill', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      const p = await pay(inv, 1500);
      await expect(invoices.update(SCHOOL, inv, { status: 'written_off' } as any, ctx)).rejects.toMatchObject({
        response: { code: 'STATUS_CHANGE_REASON_REQUIRED' },
      });

      await invoices.update(SCHOOL, inv, { status: 'written_off', reason: 'Family moved abroad' } as any, ctx);

      expect(await invoiceRow(inv)).toMatchObject({ status: 'written_off', amountPaid: 1500, amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 150000 });
      expect((await s.ledger()).find(e => e.entryType === 'write_off')).toMatchObject({ debit: -2500, credit: 0 });
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });

      await payments.voidPayment(SCHOOL, p.id, 'Cheque bounced', ctx);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'written_off', amountPaid: 0, amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 0 });
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
    });

    it('a paid invoice can be neither cancelled nor written off, and status cannot be edited to paid', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 2000);
      const unpaid = await issueInvoice(s, 2000);
      await pay(inv, 2000);
      for (const status of ['cancelled', 'written_off']) {
        await expect(invoices.update(SCHOOL, inv, { status } as any, ctx)).rejects.toMatchObject({
          response: { code: 'INVOICE_STATUS_TRANSITION' },
        });
      }
      await expect(invoices.update(SCHOOL, unpaid, { status: 'paid' } as any, ctx)).rejects.toMatchObject({
        response: { code: 'INVOICE_STATUS_TRANSITION' },
      });
    });

    it('the same idempotency key records one payment, however often it is sent', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 900);
      const idempotencyKey = '99999999-9999-4999-8999-999999999999';
      const first = await pay(inv, 100, { idempotencyKey });
      const second = await pay(inv, 100, { idempotencyKey });
      expect(second.id).toBe(first.id);
      expect(await invoiceRow(inv)).toMatchObject({ amountPaid: 100, amountDue: 800 });
      expect(await books(s)).toMatchObject({ balance: 80000, ledgerVsBalance: 0, documentsVsBalance: 0 });
    });

    it('FIN-3.4: the same key with a different amount is refused, and only the first payment is on the books (F-11)', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 900);
      const idempotencyKey = '88888888-8888-4888-8888-888888888888';
      await pay(inv, 500, { idempotencyKey });
      await expect(pay(inv, 300, { idempotencyKey })).rejects.toMatchObject({
        response: { code: 'IDEMPOTENCY_KEY_REUSED' },
      });
      expect(await invoiceRow(inv)).toMatchObject({ amountPaid: 500, amountDue: 400 });
      expect(await books(s)).toMatchObject({ balance: 40000, totalPaid: 50000, ledgerVsBalance: 0, documentsVsBalance: 0 });
    });

    it('FIN-3.6: a refund retried with its key posts once; the same key for another amount is refused (F-11)', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 900);
      const p = await pay(inv, 900);
      const idempotencyKey = '77777777-7777-4777-8777-777777777777';
      const req = { amount: 200, reason: 'Uniform returned', idempotencyKey };
      const first = await payments.refund(SCHOOL, p.id, req as any, ctx);
      const retry = await payments.refund(SCHOOL, p.id, req as any, ctx);
      expect(retry.id).toBe(first.id);
      expect(retry.refunds).toHaveLength(1);
      await expect(
        payments.refund(SCHOOL, p.id, { ...req, amount: 300 } as any, ctx),
      ).rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_KEY_REUSED' } });
      expect(await books(s)).toMatchObject({ balance: 20000, totalPaid: 70000, ledgerVsBalance: 0, documentsVsBalance: 0 });
    });

    it('FIN-3.6: two concurrent refunds with one key post one refund', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 900);
      const p = await pay(inv, 900);
      const req = { amount: 100, reason: 'Concurrent retry', idempotencyKey: '66666666-6666-4666-8666-666666666666' };
      const results = await Promise.allSettled([
        payments.refund(SCHOOL, p.id, req as any, ctx),
        payments.refund(SCHOOL, p.id, req as any, ctx),
      ]);
      expect(results.some(r => r.status === 'fulfilled')).toBe(true);
      const payment = await getRow(EntityKeyBuilder.payment(SCHOOL, p.id));
      expect(payment.refunds).toHaveLength(1);
      expect(await books(s)).toMatchObject({ balance: 10000, totalPaid: 80000, ledgerVsBalance: 0, documentsVsBalance: 0 });
    });

    it('FIN-3.8: a refund without an idempotency key is refused at the boundary', () => {
      expect(createRefundSchema.safeParse({ amount: 100, reason: 'No key' }).success).toBe(false);
      expect(createRefundSchema.safeParse({ amount: 100, reason: 'Key', idempotencyKey: randomUUID() }).success).toBe(true);
    });

    it('FIN-3.6: a retry after the refund emptied the payment replays instead of refusing as ineligible', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 500);
      const p = await pay(inv, 500);
      const req = { amount: 500, reason: 'Full refund', idempotencyKey: '55555555-5555-4555-8555-555555555555' };
      await payments.refund(SCHOOL, p.id, req as any, ctx);
      const retry = await payments.refund(SCHOOL, p.id, req as any, ctx);
      expect(retry.status).toBe('refunded');
      expect(retry.refunds).toHaveLength(1);
    });

    it('two cashiers paying one invoice in full at the same instant: one payment lands, never two', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      // Two different people: one cashier sending the same payment twice is answered with the first.
      const other = payments.recordManualPayment(SCHOOL, { invoiceId: inv, gateway: 'cash', amount: 4000 } as any, { ...ctx, userId: 'cashier-2' });
      const results = await Promise.allSettled([pay(inv, 4000), other]);
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'paid', amountPaid: 4000, amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 400000, ledgerVsBalance: 0, documentsVsBalance: 0 });
      expect((await rows(`PAYMENT#${SCHOOL}#`)).filter(p => p.invoiceId === inv)).toHaveLength(1);
    });

    it('a statement is rebuilt from the ledger: its totals tie out, its closing equals the account, and it is repeatable', async () => {
      const s = await newStudent();
      const a = await issueInvoice(s, 4000);
      const b = await issueInvoice(s, 900);
      const p = await pay(a, 4000);
      await pay(b, 100);
      await payments.voidPayment(SCHOOL, p.id, 'wrong invoice', ctx);
      const today = localIsoDate(TIME_ZONE);

      const one = await statements.getStatement(SCHOOL, s.accountId, ctx, { from: today, to: today });
      const two = await statements.getStatement(SCHOOL, s.accountId, ctx, { from: today, to: today });

      expect({ ...two, generatedAt: one.generatedAt }).toEqual(one);
      expect(one.truncated).toBe(false);
      expect(paisa(one.previousBalance)).toBe(0);
      // Independent sums over the raw ledger rows.
      const ledger = await s.ledger();
      expect(paisa(one.periodCharges)).toBe(ledger.reduce((t, e) => t + paisa(e.debit), 0));
      expect(paisa(one.periodPayments)).toBe(ledger.reduce((t, e) => t + paisa(e.credit), 0));
      expect(paisa(one.closingBalance)).toBe(paisa(one.previousBalance) + paisa(one.periodCharges) - paisa(one.periodPayments));
      expect(paisa(one.closingBalance)).toBe((await books(s)).balance);
      expect(paisa(one.lines[one.lines.length - 1].balance)).toBe(paisa(one.closingBalance));
      // Lines come in the order they were written: each invoice before anything paid against it.
      const descriptions = one.lines.map(l => l.description);
      const at = (needle: RegExp) => descriptions.findIndex(d => needle.test(d));
      expect(at(/INV-AUD-\d+ issued/)).toBe(0);
      expect(at(/voided/)).toBe(descriptions.length - 1);
      expect(one.lines.map(l => l.createdAt)).toEqual([...one.lines.map(l => l.createdAt)].sort());
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // FIN-5.5 — charge adjustment (D-3 "price reduced").
  // ──────────────────────────────────────────────────────────────────────────
  describe('charge adjustment (FIN-5.5)', () => {
    const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    beforeAll(() => { process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true'; });
    afterAll(() => {
      if (flag === undefined) delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
      else process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag;
    });
    const adjust = (invoiceId: string, amount: number, idempotencyKey = randomUUID()) =>
      invoices.adjustCharge(SCHOOL, invoiceId, { amount, reason: 'Stationery kit price reduced by supplier', idempotencyKey }, ctx);

    it('4,000 invoice, 1,000 paid, adjust 1,000 → due 2,000, balance −1,000, totalPaid unchanged', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      await pay(inv, 1000);
      const before = await books(s);

      await adjust(inv, 1000);

      const after = await books(s);
      expect(await invoiceRow(inv)).toMatchObject({ amountPaid: 1000, amountCredited: 1000, amountDue: 2000, status: 'partially_paid' });
      expect(after.balance).toBe(before.balance - 100000);
      expect(after.totalPaid).toBe(before.totalPaid);
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });

      const audit = (await rows(`AUDIT#FIN#INVOICE#${inv}#`)).filter(r => r.action === 'invoice.charge_adjusted');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ amount: 1000, reason: 'Stationery kit price reduced by supplier' });
    });

    it('the next payment keeps the credit: paying the remaining 2,000 settles the invoice', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      await pay(inv, 1000);
      await adjust(inv, 1000);

      await pay(inv, 2000);

      expect(await invoiceRow(inv)).toMatchObject({ amountPaid: 3000, amountCredited: 1000, amountDue: 0, status: 'paid' });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 300000 });
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
    });

    it('a retried key posts once; more than is due is refused and writes nothing', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      const key = randomUUID();
      await adjust(inv, 500, key);
      await adjust(inv, 500, key);
      await expect(adjust(inv, 3500.01)).rejects.toMatchObject({ response: { code: 'ADJUSTMENT_EXCEEDS_AMOUNT_DUE' } });

      expect(await invoiceRow(inv)).toMatchObject({ amountCredited: 500, amountDue: 3500 });
      expect((await s.ledger()).filter(e => e.entryType === 'adjustment')).toHaveLength(1);
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
    });

    it('FIN-5.7: a price-reduced refund on a part-paid invoice keeps what is owed; return_money re-opens it', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      const p = await pay(inv, 2000);

      await payments.refund(SCHOOL, p.id, { amount: 500, reason: 'Book not supplied', idempotencyKey: randomUUID(), mode: 'price_reduced' }, ctx);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'partially_paid', amountPaid: 1500, amountCredited: 500, amountDue: 2000 });
      expect(await books(s)).toMatchObject({ balance: 200000, totalPaid: 150000 });

      await payments.refund(SCHOOL, p.id, { amount: 500, reason: 'Overpaid at the desk', idempotencyKey: randomUUID() }, ctx);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'partially_paid', amountPaid: 1000, amountCredited: 500, amountDue: 2500 });
      expect(await books(s)).toMatchObject({ balance: 250000, totalPaid: 100000 });

      const ledger = await s.ledger();
      expect(ledger.filter(e => e.entryType === 'adjustment').map(e => [e.debit, e.credit])).toEqual([[-500, 0]]);
      expect(ledger.filter(e => e.entryType === 'refund').map(e => [e.debit, e.credit])).toEqual([[0, -500], [0, -500]]);
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
    });

    it('FIN-5.7: a price-reduced refund retried with its key posts once', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      const p = await pay(inv, 4000);
      const req = { amount: 1000, reason: 'Kit cheaper', idempotencyKey: randomUUID(), mode: 'price_reduced' as const };
      await payments.refund(SCHOOL, p.id, req, ctx);
      await payments.refund(SCHOOL, p.id, req, ctx);
      await expect(payments.refund(SCHOOL, p.id, { ...req, mode: 'return_money' }, ctx)).rejects.toMatchObject({
        response: { code: 'IDEMPOTENCY_KEY_REUSED' },
      });
      expect(await invoiceRow(inv)).toMatchObject({ amountPaid: 3000, amountCredited: 1000, amountDue: 0, status: 'paid' });
      expect((await invoiceRow(inv)).adjustments).toHaveLength(1);
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
    });

    it('FIN-5.11: a credit note applied to an invoice survives the next payment; books and reconciliation clean', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4100);
      const cn = createCreditNoteEntity(
        TENANT,
        SCHOOL,
        { studentAccountId: s.accountId, studentId: s.studentId, amount: 1000, currency: 'NPR', type: 'scholarship', description: 'Merit scholarship', effectiveDate: '2026-11-01' },
        ctx.userId,
      );
      await docClient.send(new PutCommand({ TableName: TABLE, Item: cn }));
      await adjust(inv, 100);

      const applied = await creditNotes.apply(SCHOOL, cn.creditNoteId, { invoiceId: inv, amount: 1000, idempotencyKey: randomUUID() }, ctx);
      expect(applied).toMatchObject({ remainingAmount: 0, status: 'applied' });
      expect(await invoiceRow(inv)).toMatchObject({ amountCredited: 1100, amountDue: 3000 });
      await expect(creditNotes.apply(SCHOOL, cn.creditNoteId, { invoiceId: inv, amount: 1, idempotencyKey: randomUUID() }, ctx)).rejects.toMatchObject({
        response: { code: 'CREDIT_NOTE_NOT_ACTIVE' },
      });

      await pay(inv, 3000);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'paid', amountPaid: 3000, amountCredited: 1100, amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 300000 });
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });

      const note = await getRow(cn.entityKey);
      const violations = reconcile(
        [(await s.account()) as any],
        (await s.invoices()) as any,
        (await s.ledger()) as any,
        [note as any],
      );
      expect(violations).toEqual([]);
    });

    it('FIN-5.11 acceptance: credited, part-paid, the payment voided, then cancelled; reconciliation clean', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      const cn = createCreditNoteEntity(
        TENANT,
        SCHOOL,
        { studentAccountId: s.accountId, studentId: s.studentId, amount: 1000, currency: 'NPR', type: 'scholarship', description: 'Merit scholarship', effectiveDate: '2026-11-01' },
        ctx.userId,
      );
      await docClient.send(new PutCommand({ TableName: TABLE, Item: cn }));
      await creditNotes.apply(SCHOOL, cn.creditNoteId, { invoiceId: inv, amount: 1000, idempotencyKey: randomUUID() }, ctx);
      const p = await pay(inv, 1500);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'partially_paid', amountPaid: 1500, amountCredited: 1000, amountDue: 1500 });

      await payments.voidPayment(SCHOOL, p.id, 'Paid at the wrong school', ctx);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'issued', amountPaid: 0, amountCredited: 1000, amountDue: 3000 });

      await invoices.update(SCHOOL, inv, { status: 'cancelled', reason: 'Raised for the wrong term' } as any, ctx);
      expect(await invoiceRow(inv)).toMatchObject({ status: 'cancelled', amountDue: 0, amountCredited: 1000 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 0 });
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });

      const violations = reconcile(
        [(await s.account()) as any],
        (await s.invoices()) as any,
        (await s.ledger()) as any,
        [(await getRow(cn.entityKey)) as any],
      );
      expect(violations).toEqual([]);
    });

    it('voiding a payment after an adjustment re-opens only what was paid', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      const p = await pay(inv, 3000);
      await adjust(inv, 1000);
      expect(await invoiceRow(inv)).toMatchObject({ amountDue: 0, status: 'paid' });

      await payments.voidPayment(SCHOOL, p.id, 'Cheque bounced', ctx);

      expect(await invoiceRow(inv)).toMatchObject({ amountPaid: 0, amountCredited: 1000, amountDue: 3000 });
      expect((await books(s)).balance).toBe(300000);
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Current behaviour whose rightness is an accounting-policy decision.
  // ──────────────────────────────────────────────────────────────────────────
  describe('current behaviour to be decided (policy)', () => {
    it('no credit on account: money beyond the invoice and previous balance is refused', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
      await expect(pay(inv, 5000)).rejects.toMatchObject({ response: { code: 'PAYMENT_EXCEEDS_ALLOCATABLE' } });
      expect(await books(s)).toMatchObject({ balance: 400000, totalPaid: 0, ledgerVsBalance: 0 });
    });

    it('a back-dated payment keeps its paid date on the receipt but posts to the ledger on the day it is keyed', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 900);
      const p = await pay(inv, 100, { paidDate: '2026-01-15' });
      expect(p.paidAt).toBe('2026-01-15');
      const credit = (await s.ledger()).find(e => e.entryType === 'payment');
      expect(credit?.date).toBe(localIsoDate(TIME_ZONE));
    });

    it('a previous (opening) balance is dated the day it is keyed, so it reads as a charge of the current period', async () => {
      const s = await newStudent();
      await accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', 'Previous due', ctx);
      const today = localIsoDate(TIME_ZONE);
      const statement = await statements.getStatement(SCHOOL, s.accountId, ctx, { from: today, to: today });

      expect(paisa(statement.previousBalance)).toBe(0);
      expect(paisa(statement.periodCharges)).toBe(200000);
      expect(statement.lines[0]).toMatchObject({
        entryType: 'opening_balance',
        date: today,
        effectiveDate: '2026-10-29',
        debit: 2000,
      });
      expect(statement.lines[0].description).toContain('as of 2026-10-29');
      expect(await books(s)).toMatchObject({ balance: 200000, ledgerVsBalance: 0, documentsVsBalance: 0 });
    });

    it('FIN-6.3 (D-10): a previous balance on an account with EdForge invoices needs confirmation and a note', async () => {
      const s = await newStudent();
      await issueInvoice(s, 20000);

      await expect(
        accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', 'Previous due', ctx),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_HAS_HISTORY' } });
      await expect(
        accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', undefined, ctx, { confirmExistingHistory: true }),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_NOTE_REQUIRED' } });
      expect(await books(s)).toMatchObject({ balance: 2000000, ledgerVsBalance: 0, documentsVsBalance: 0 });

      await accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', 'Checked: not in the 20,000 invoiced', ctx, {
        confirmExistingHistory: true,
      });
      expect(await books(s)).toMatchObject({ balance: 2200000, ledgerVsBalance: 0, documentsVsBalance: 0 });
      expect(await reconcileStudent(s)).toEqual([]);
    });
  });

  describe('Sprint 6: opening balances', () => {
    it('FIN-6.1: a revision racing a payment against the previous balance never leaves settled above the balance', async () => {
      for (let round = 0; round < 5; round++) {
        const s = await newStudent();
        await accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', undefined, ctx);
        const inv = await issueInvoice(s, 1000);

        const [payment, revision] = await Promise.allSettled([
          pay(inv, 2500),
          accounts.setOpeningBalance(SCHOOL, s.accountId, 1000, '2026-10-29', 'Corrected', ctx, { confirmExistingHistory: true }),
        ]);

        expect(payment.status === 'fulfilled' && revision.status === 'fulfilled').toBe(false);
        if (revision.status === 'rejected') {
          expect(['OPENING_BALANCE_BELOW_SETTLED', 'CONCURRENT_UPDATE']).toContain(revision.reason?.response?.code);
        }
        const account = await s.account();
        expect(paisa(account.openingBalanceSettled ?? 0)).toBeLessThanOrEqual(paisa(account.openingBalance ?? 0));
        await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
        expect(await reconcileStudent(s)).toEqual([]);
      }
    });

    it('FIN-6.2: revising 2,000 down to 1,800 after 1,500 collected posts a negative debit; totalPaid unchanged', async () => {
      const s = await newStudent();
      await accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', undefined, ctx);
      const inv = await issueInvoice(s, 1000);
      await pay(inv, 2500);
      const before = await s.account();
      const confirmed = { confirmExistingHistory: true };

      await expect(
        accounts.setOpeningBalance(SCHOOL, s.accountId, 1000, '2026-10-29', 'Corrected', ctx, confirmed),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_BELOW_SETTLED' } });
      await accounts.setOpeningBalance(SCHOOL, s.accountId, 1800, '2026-10-29', 'Previous school corrected its figure', ctx, confirmed);

      const after = await s.account();
      expect(after).toMatchObject({ openingBalance: 1800, openingBalanceSettled: 1500, balance: 300 });
      expect(after.totalPaid).toBe(before.totalPaid);
      expect(after.lastPaymentDate).toBe(before.lastPaymentDate);
      const revision = (await s.ledger()).filter(e => e.entryType === 'adjustment' && e.referenceId === `OPENING#${s.accountId}`);
      expect(revision).toEqual([expect.objectContaining({ debit: -200, credit: 0 })]);
      await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
      expect(await reconcileStudent(s)).toEqual([]);
    });

    it('FIN-6.2: after a downward revision, voiding or refunding the payment that settled it keeps the books', async () => {
      for (const reverse of ['void', 'refund'] as const) {
        const s = await newStudent();
        await accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', undefined, ctx);
        const inv = await issueInvoice(s, 1000);
        const p = await pay(inv, 2500);
        await accounts.setOpeningBalance(SCHOOL, s.accountId, 1800, '2026-10-29', 'Corrected', ctx, { confirmExistingHistory: true });
        const totalPaidBefore = (await s.account()).totalPaid;

        if (reverse === 'void') await payments.voidPayment(SCHOOL, p.id, 'Keyed against the wrong student', ctx);
        else await payments.refund(SCHOOL, p.id, { amount: 2500, reason: 'Paid twice by the family', idempotencyKey: randomUUID() }, ctx);

        const after = await s.account();
        expect(after).toMatchObject({ openingBalance: 1800, openingBalanceSettled: 0, balance: 2800 });
        expect(paisa(after.totalPaid)).toBe(paisa(totalPaidBefore) - 250000);
        await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
        expect(await reconcileStudent(s)).toEqual([]);
      }
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Findings. Each `it.failing` states the expected behaviour; see the audit.
  // ──────────────────────────────────────────────────────────────────────────
  describe('findings (expected behaviour, not met today)', () => {
    /**
     * F-01. The sample statement's "Stationery kit price reduced by supplier —
     * refunding difference" case. The family paid 4,000 in full; the price
     * fell by 1,000; 1,000 is handed back. They then owe nothing.
     *
     * Fixed by FIN-5.7 (D-3): a `price_reduced` refund lowers the charge by
     * what it hands back, in the refund's own transaction. A `return_money`
     * refund still makes the amount due again (pinned in the charge-adjustment block).
     */
    it('F-01 refunding a price reduction on a paid invoice leaves the family owing nothing (fixed by FIN-5.7)', async () => {
      const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
      process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true';
      try {
        const s = await newStudent();
        const inv = await issueInvoice(s, 4000);
        const p = await pay(inv, 4000);
        const before = await books(s);

        await payments.refund(
          SCHOOL,
          p.id,
          {
            amount: 1000,
            reason: 'Stationery kit price reduced by supplier — refunding difference',
            idempotencyKey: randomUUID(),
            mode: 'price_reduced',
          },
          ctx,
        );

        const after = await books(s);
        expect(after.totalPaid).toBe(before.totalPaid - 100000);
        expect(after.balance).toBe(before.balance);
        expect(after.balance).toBe(0);
        expect(await invoiceRow(inv)).toMatchObject({ status: 'paid', amountPaid: 3000, amountCredited: 1000, amountDue: 0 });
        await assertBooks({ doc: docClient, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.studentId });
      } finally {
        if (flag === undefined) delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
        else process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag;
      }
    });

    /**
     * F-02. A parent pays online, the gateway takes the money, and the browser
     * never returns to EdForge. The scheduled sweep finds the pending payment,
     * confirms it with the gateway and marks it completed with a receipt
     * number, leaving "invoice/ledger reconciliation" to the reconcile
     * endpoint. That endpoint treats `completed` as final and does nothing.
     */
    it.failing('F-02 an online payment confirmed by the sweep reaches the invoice and the ledger', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 4000);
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
          gatewaySessionId: 'session-1',
          paidBy: 'parent-1',
        } as any,
        'parent-1',
      );
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      await docClient.send(new PutCommand({ TableName: TABLE, Item: { ...pending, createdAt: anHourAgo } }));
      await docClient.send(
        new PutCommand({
          TableName: TABLE,
          Item: { tenantId: TENANT, entityKey: EntityKeyBuilder.gatewayConfig(SCHOOL, 'esewa'), isEnabled: true },
        }),
      );
      expect(pending.gsi1pk).toBe(GSIKeyBuilder.schoolScope(TENANT, SCHOOL));

      const swept = await sweep.sweep();
      expect(swept.completed).toBe(1);
      const payment = await getRow(pending.entityKey);
      expect(payment).toMatchObject({ status: 'completed' });
      expect(payment.receiptNumber).toBeTruthy();

      // The documented follow-up step.
      await payments.reconcilePayment(SCHOOL, pending.paymentId, ctx);

      // 4,000 was received and receipted, so the invoice is paid and the family owes nothing.
      expect(await invoiceRow(inv)).toMatchObject({ status: 'paid', amountDue: 0 });
      expect(await books(s)).toMatchObject({ balance: 0, totalPaid: 400000 });
    });

    /**
     * F-04. Revising a previous balance below what has already been paid
     * against it. 2,000 carried forward, 1,500 collected against it, then the
     * operator corrects the carry-forward to 1,000.
     */
    it('F-04 a previous balance cannot be revised below what was already collected against it (fixed by FIN-6.1)', async () => {
      const s = await newStudent();
      await accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-10-29', undefined, ctx);
      const inv = await issueInvoice(s, 1000);
      await pay(inv, 2500); // 1,000 to the invoice, 1,500 to the previous balance
      expect(await s.account()).toMatchObject({ openingBalance: 2000, openingBalanceSettled: 1500, balance: 500 });

      await expect(
        accounts.setOpeningBalance(SCHOOL, s.accountId, 1000, '2026-10-29', 'Corrected', ctx, { confirmExistingHistory: true }),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_BELOW_SETTLED' } });

      const account = await s.account();
      const after = await books(s);
      // Whatever the policy (refuse, or record the 500 as a credit), these must hold:
      expect(paisa(account.openingBalanceSettled ?? 0)).toBeLessThanOrEqual(paisa(account.openingBalance ?? 0));
      expect(after.documentsVsBalance).toBe(0);
    });

    /**
     * F-05. Balances are IEEE doubles added without rounding. Two invoices of
     * 0.10 and 0.20, each paid in full, leave a balance that is not zero.
     */
    it('F-05 an account whose invoices are all paid has a balance of exactly zero (fixed by FIN-3.10)', async () => {
      const s = await newStudent();
      const a = await issueInvoice(s, 0.1);
      const b = await issueInvoice(s, 0.2);
      await pay(a, 0.1);
      await pay(b, 0.2);

      const after = await books(s);
      expect(after.balance).toBe(0); // rounds to zero paisa…
      expect(after.rawBalance).toBe(0); // …but the stored number is 2.78e-17,
      // which is what `balance > 0` filters and the school summary compare against.
      const summary = await accounts.getSummary(SCHOOL, ctx);
      const withBalance = (await accounts.list(SCHOOL, ctx, { hasOutstandingBalance: true, limit: 500 })).items;
      expect(withBalance.map(x => x.studentId)).not.toContain(s.studentId);
      expect(summary.accountsWithBalance).toBe(withBalance.length);
    });

    /**
     * F-05. The same float arithmetic in the refund ceiling: 50.10 + 50.20 is
     * 100.30000000000001, which is "more than" the 100.30 that was paid.
     */
    it('F-05 a payment of 100.30 can be refunded as 50.10 and then 50.20 (fixed by FIN-3.11)', async () => {
      const s = await newStudent();
      const inv = await issueInvoice(s, 100.3);
      const p = await pay(inv, 100.3);
      await payments.refund(SCHOOL, p.id, { amount: 50.1, reason: 'first half', idempotencyKey: randomUUID() }, ctx);
      await payments.refund(SCHOOL, p.id, { amount: 50.2, reason: 'second half', idempotencyKey: randomUUID() }, ctx);
      expect((await getRow(EntityKeyBuilder.payment(SCHOOL, p.id))).status).toBe('refunded');
    });

    /**
     * F-06. Request contracts. Amounts may carry fractions of a paisa, and a
     * manual payment's `paidDate` is any string at all; it is stored as
     * `paidAt` and becomes part of an index sort key.
     */
    it('F-06 amounts finer than one paisa are refused at the boundary (payments and refunds: FIN-3.13)', () => {
      const base = { invoiceId: '00000000-0000-4000-8000-000000000001', gateway: 'cash' };
      expect(recordManualPaymentSchema.safeParse({ ...base, amount: 10.005 }).success).toBe(false);
      expect(createRefundSchema.safeParse({ amount: 0.001, reason: 'x' }).success).toBe(false);
    });

    /**
     * F-07. "Today" for a previous balance's as-of date is the UTC day, while
     * ledger dates and statements use the school's day. From midnight to 05:45
     * in Kathmandu the two differ, and the operator's own today is "the future".
     */
    it('F-07 a previous balance as of the school\'s own today is accepted just after local midnight (fixed by FIN-3.16)', async () => {
      const s = await newStudent();
      const timersNotFaked = [
        'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
        'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
      ] as const;
      // 00:45 on 13 Nov in Kathmandu; still 12 Nov in UTC.
      jest.useFakeTimers({ doNotFake: [...timersNotFaked], now: new Date('2026-11-12T19:00:00.000Z') });
      try {
        expect(localIsoDate(TIME_ZONE)).toBe('2026-11-13');
        await accounts.setOpeningBalance(SCHOOL, s.accountId, 2000, '2026-11-13', undefined, ctx);
      } finally {
        jest.useRealTimers();
      }
      expect(await books(s)).toMatchObject({ balance: 200000 });
    });

    it('F-06 a manual payment refuses a paidDate that is not a date, or lies in the future (fixed by FIN-3.3)', async () => {
      const base = { invoiceId: '00000000-0000-4000-8000-000000000001', gateway: 'cash', amount: 100 };
      for (const paidDate of ['yesterday-ish', 'not-a-date', '', '2026-02-30', '2026-1-5']) {
        expect(recordManualPaymentSchema.safeParse({ ...base, paidDate }).success).toBe(false);
      }
      const s = await newStudent();
      const inv = await issueInvoice(s, 900);
      await expect(pay(inv, 100, { paidDate: '2099-01-01' })).rejects.toMatchObject({
        response: { code: 'PAYMENT_DATE_IN_FUTURE' },
      });
      const today = localIsoDate(TIME_ZONE);
      const ok = await pay(inv, 100, { paidDate: today });
      expect(ok.paidAt).toBe(today);
      expect(await books(s)).toMatchObject({ balance: 80000, ledgerVsBalance: 0, documentsVsBalance: 0 });
    });
  });
});
