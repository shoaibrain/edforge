/**
 * Server-resolved payment targets (Sprint 11 Phase 1, #877), every payment
 * shape on every surface, against DynamoDB Local with the real finance
 * services. Only the identity and events edges are stubbed.
 *
 * Run:
 *   cd server/application
 *   LOCALSTACK_ENDPOINT=http://localhost:8000 npm run test:integration -- finance-payment-targets
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { paymentResponseSchema, type Payment } from '@aibrains/shared-types';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { createInvoiceEntity, type InvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import * as receiptRenderer from '../../microservices/finance/src/payments/receipt-pdf.renderer';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';
import { assertBooks } from './finance-books';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-targets-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111111';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222222';
const ctx = {
  tenantId: TENANT, userId: 'operator-1', email: 'ops@example.com', role: 'TenantAdmin', jwtToken: 'jwt', schoolId: SCHOOL,
} as any;

const S = {
  sunita: { id: '10000000-0000-4000-8000-000000000001', name: 'Sunita Rai', grade: '5' },
  bikash: { id: '10000000-0000-4000-8000-000000000002', name: 'Bikash Thapa', grade: '5' },
  asha: { id: '10000000-0000-4000-8000-000000000003', name: 'Asha Gurung', grade: '4' },
  anil: { id: '10000000-0000-4000-8000-000000000004', name: 'Anil Gurung', grade: '6' },
  ramesh: { id: '10000000-0000-4000-8000-000000000005', name: 'Ramesh Shrestha', grade: '5' },
};
const OPENING_AS_OF = '2026-04-14';
const RECEIPT_TEMPLATE = {
  pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
  header: { showLogo: true, showSchoolName: true, showSchoolAddress: true, showContact: true },
  footer: { showPageNumbers: true, showSignatureLine: false, showThankYou: true },
  dateFormat: 'dual', numberFormat: 'south-asian', currencyDisplay: 'iso-code', labelLanguages: ['en', 'ne'],
  lineItemColumns: { description: true, amount: true, taxAmount: true, total: true },
  totalsSection: { showSubtotal: true, showTaxTotal: true, showDiscountTotal: true },
  paymentDetails: { showPaymentMethod: true, showTransactionId: true, showPaidBy: true },
  taxBreakdownSection: { showPanNumber: true, showVatNumber: true },
};

const gsi = (n: number) => ({
  IndexName: `GSI${n}`,
  KeySchema: [
    { AttributeName: `gsi${n}pk`, KeyType: 'HASH' as const },
    { AttributeName: `gsi${n}sk`, KeyType: 'RANGE' as const },
  ],
  Projection: { ProjectionType: 'ALL' as const },
});

function draftInvoice(student: { id: string; name: string; grade: string }, accountId: string, invoiceNumber: string, amount: number): InvoiceEntity {
  return createInvoiceEntity(TENANT, SCHOOL, {
    invoiceNumber, studentAccountId: accountId, studentId: student.id, studentName: student.name,
    schoolName: 'Test School', academicYear: '2083',
    lineItems: [{ id: 'li', feeStructureId: 'fs', description: 'Tuition', amount, quantity: 1, discount: 0, taxRate: 0, taxAmount: 0, total: amount } as any],
    subtotal: amount, taxTotal: 0, discountTotal: 0, grandTotal: amount,
    dueDate: '2026-12-15', issuedDate: localIsoDate(STUB_TIME_ZONE), status: 'draft', currency: 'NPR',
    gradeLevel: student.grade, gradeLevelResolutionStatus: 'resolved',
  }, ctx.userId);
}

describe('payment targets: every payment shape, every surface', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let payments: PaymentsService;
  let identity: any;
  const inv: Record<string, InvoiceEntity> = {};
  const pay: Record<string, string> = {};

  beforeAll(async () => {
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 't', secretAccessKey: 't' } });
    const attrs = ['tenantId', 'entityKey', ...[1, 2, 3, 14].flatMap(n => [`gsi${n}pk`, `gsi${n}sk`])];
    await raw.send(new CreateTableCommand({
      TableName: TABLE, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: attrs.map(a => ({ AttributeName: a, AttributeType: 'S' })),
      GlobalSecondaryIndexes: [gsi(1), gsi(2), gsi(3), gsi(14)],
    }));
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    const byId = new Map(Object.values(S).map(s => [s.id, s]));
    identity = financeIdentityStub({
      getSchoolName: jest.fn().mockResolvedValue('Test School'),
      getBranding: jest.fn().mockResolvedValue({ branding: null, urls: undefined }),
      getCurrentTemplate: jest.fn().mockResolvedValue({ templateConfig: RECEIPT_TEMPLATE, source: 'persisted' }),
      getStudentInfo: jest.fn(async (studentId: string) => {
        const s = byId.get(studentId);
        return s ? { studentId, firstName: s.name.split(' ')[0], lastName: s.name.split(' ')[1], gradeLevel: s.grade } : null;
      }),
    });
    const accounts = new StudentAccountsService(ddb, identity);
    const invoices = new InvoicesService(ddb, financeEventsStub(), identity, { getSettings: jest.fn().mockResolvedValue(null) } as any,
      { nextInvoiceNumber: jest.fn() } as any, { getByIds: jest.fn().mockResolvedValue([]) } as any, accounts, { optimize: jest.fn(async (u: any) => u) } as any);
    let r = 0;
    payments = new PaymentsService(ddb, financeEventsStub(), { nextReceiptNumber: jest.fn(async () => `RCP-${String(++r).padStart(4, '0')}`) } as any,
      invoices, accounts, {} as any, {} as any, identity, { optimize: jest.fn(async (u: any) => u) } as any);

    const acct: Record<string, any> = {};
    for (const [k, s] of Object.entries(S)) acct[k] = await accounts.getOrCreate(SCHOOL, s.id, s.name, ctx);
    for (const k of ['sunita', 'bikash', 'asha', 'anil']) {
      await accounts.setOpeningBalance(SCHOOL, acct[k].accountId, 5000, OPENING_AS_OF, 'Brought forward', ctx);
    }
    const numbers = { bikash: 'INV-2083-0101', asha: 'INV-2083-0102', anil: 'INV-2083-0103', ramesh: 'INV-2083-0104' };
    const amounts = { bikash: 2000, asha: 1500, anil: 1500, ramesh: 1000 };
    for (const k of ['bikash', 'asha', 'anil', 'ramesh'] as const) {
      const draft = draftInvoice(S[k], acct[k].accountId, numbers[k], amounts[k]);
      await doc.send(new PutCommand({ TableName: TABLE, Item: draft }));
      await invoices.issue(SCHOOL, draft.invoiceId, ctx);
      inv[k] = (await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: draft.entityKey } }))).Item as InvoiceEntity;
    }

    const record = async (dto: Record<string, unknown>) => (await payments.recordManualPayment(SCHOOL, dto as any, ctx)).id;
    pay.openingOnly = await record({
      applications: [{ targetType: 'opening_balance', studentId: S.sunita.id, amount: 1200 }],
      gateway: 'cash', amount: 1200, idempotencyKey: randomUUID(),
    });
    pay.mixed = await record({ invoiceId: inv.bikash.invoiceId, gateway: 'cash', amount: 3000, idempotencyKey: randomUUID() });
    pay.family = await record({
      applications: [{ invoiceId: inv.asha.invoiceId, amount: 1500 }, { invoiceId: inv.anil.invoiceId, amount: 1500 }],
      gateway: 'cheque', amount: 3000, idempotencyKey: randomUUID(),
    });
    pay.siblingsOpening = await record({
      applications: [
        { targetType: 'opening_balance', studentId: S.asha.id, amount: 700 },
        { targetType: 'opening_balance', studentId: S.anil.id, amount: 800 },
      ],
      gateway: 'cash', amount: 1500, idempotencyKey: randomUUID(),
    });
    pay.plain = await record({ invoiceId: inv.ramesh.invoiceId, gateway: 'cash', amount: 600 });
    pay.voidedOpening = await record({
      applications: [{ targetType: 'opening_balance', studentId: S.sunita.id, amount: 300 }],
      gateway: 'cash', amount: 300, idempotencyKey: randomUUID(),
    });
    await payments.voidPayment(SCHOOL, pay.voidedOpening, 'keyed twice', ctx);
    pay.refunded = await record({ invoiceId: inv.ramesh.invoiceId, gateway: 'cash', amount: 400 });
    await payments.refund(SCHOOL, pay.refunded, { amount: 100, reason: 'overpaid', idempotencyKey: randomUUID() } as any, ctx);
  });

  afterAll(async () => {
    try {
      await raw?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    raw?.destroy();
  });

  const target = {
    invoice: (k: 'bikash' | 'asha' | 'anil' | 'ramesh', amount: number) => ({
      kind: 'invoice', invoiceId: inv[k].invoiceId, invoiceNumber: inv[k].invoiceNumber, studentId: S[k].id, studentName: S[k].name, amount,
    }),
    previous: (k: 'sunita' | 'bikash' | 'asha' | 'anil', amount: number) => ({
      kind: 'previous_balance', studentId: S[k].id, studentName: S[k].name, asOf: OPENING_AS_OF, amount,
    }),
  };
  const expected = () => ({
    openingOnly: { studentId: S.sunita.id, studentName: 'Sunita Rai', invoiceNumber: null, targets: [target.previous('sunita', 1200)] },
    mixed: {
      studentId: S.bikash.id, studentName: 'Bikash Thapa', invoiceNumber: 'INV-2083-0101',
      targets: [target.invoice('bikash', 2000), target.previous('bikash', 1000)],
    },
    family: { studentName: 'Asha Gurung, Anil Gurung', invoiceNumber: null, targets: [target.invoice('asha', 1500), target.invoice('anil', 1500)] },
    siblingsOpening: { studentName: 'Asha Gurung, Anil Gurung', invoiceNumber: null, targets: [target.previous('asha', 700), target.previous('anil', 800)] },
    plain: { studentId: S.ramesh.id, studentName: 'Ramesh Shrestha', invoiceNumber: 'INV-2083-0104', targets: [target.invoice('ramesh', 600)] },
    voidedOpening: { studentId: S.sunita.id, studentName: 'Sunita Rai', invoiceNumber: null, targets: [target.previous('sunita', 300)] },
    refunded: { studentId: S.ramesh.id, studentName: 'Ramesh Shrestha', invoiceNumber: 'INV-2083-0104', targets: [target.invoice('ramesh', 400)] },
  });
  const byLabel = (items: Payment[]) =>
    Object.fromEntries(items.map(p => [Object.entries(pay).find(([, id]) => id === p.id)![0], p]));

  it('the school payments list names the student and what was paid on every row', async () => {
    const res = await payments.listBySchool(SCHOOL, ctx, { limit: 50 });
    const rows = byLabel(res.items);
    for (const [label, want] of Object.entries(expected())) {
      expect(rows[label]).toMatchObject(want);
      expect(() => paymentResponseSchema.parse(rows[label])).not.toThrow();
    }
    expect(rows.family.studentId).toBeUndefined();
    expect(rows.siblingsOpening.studentId).toBeUndefined();
    expect(rows.voidedOpening.status).not.toBe('completed');
    expect(rows.refunded.refunds).toHaveLength(1);
  });

  it('payment detail names the student for every shape, including plain invoice payments', async () => {
    for (const [label, want] of Object.entries(expected())) {
      const { payment } = await payments.getWithOwnershipTargets(SCHOOL, pay[label], ctx);
      expect(payment).toMatchObject(want);
    }
  });

  it('detail ownership covers every student a payment touched', async () => {
    const owners = async (label: string) => (await payments.getWithOwnershipTargets(SCHOOL, pay[label], ctx)).ownershipStudentIds;
    expect(await owners('openingOnly')).toEqual([S.sunita.id]);
    expect(await owners('mixed')).toEqual([S.bikash.id]);
    expect(new Set(await owners('family'))).toEqual(new Set([S.asha.id, S.anil.id]));
    expect(new Set(await owners('siblingsOpening'))).toEqual(new Set([S.asha.id, S.anil.id]));
  });

  it('the grade filter lists a previous-balance payment under its student\'s grade', async () => {
    const grade = async (g: string) =>
      (await payments.listBySchoolAndGrade(SCHOOL, g, ctx, { limit: 50 })).items;
    const five = byLabel(await grade('5'));
    expect(Object.keys(five).sort()).toEqual(['mixed', 'openingOnly', 'plain', 'refunded', 'voidedOpening']);
    expect(five.openingOnly).toMatchObject(expected().openingOnly);
    // A payment across students in different grades lists under none of them.
    expect(Object.keys(byLabel(await grade('4')))).toEqual([]);
  });

  it('the by-invoice list names targets for staff, and limits a family row to the parent\'s own student', async () => {
    const staff = byLabel(await payments.listByInvoice(SCHOOL, inv.asha.invoiceId, ctx));
    expect(staff.family).toMatchObject(expected().family);

    identity.getLinkedStudentIds.mockResolvedValueOnce([S.asha.id]);
    const parent = byLabel(await payments.listByInvoice(SCHOOL, inv.asha.invoiceId, ctx, { parentScoped: true }));
    expect(parent.family).toMatchObject({ studentId: S.asha.id, studentName: 'Asha Gurung', invoiceNumber: 'INV-2083-0102', targets: [target.invoice('asha', 1500)] });
    expect(parent.family.applications).toBeUndefined();
    expect(JSON.stringify(parent.family)).not.toContain(S.anil.id);
    expect(JSON.stringify(parent.family)).not.toContain('Anil');

    identity.getLinkedStudentIds.mockResolvedValueOnce([S.asha.id, S.anil.id]);
    const both = byLabel(await payments.listByInvoice(SCHOOL, inv.asha.invoiceId, ctx, { parentScoped: true }));
    expect(both.family).toMatchObject(expected().family);
  });

  it('the CSV export fills the Student column and says what each payment went to', async () => {
    const lines: string[] = [];
    for await (const line of payments.streamPaymentsCsvRows(SCHOOL, ctx)) lines.push(line.trim());
    const [header, ...rows] = lines;
    expect(header).toBe('Receipt #,Student,Invoice #,Amount,Gateway,Status,Paid Date,Created Date');
    const cells = Object.fromEntries(rows.map(r => {
      const [receipt, student, invoiceCell] = [...r.matchAll(/"((?:[^"]|"")*)"|([^,]+)/g)].map(m => (m[1] ?? m[2]).replace(/""/g, '"'));
      return [receipt, { student, invoiceCell }];
    }));
    const byReceipt = async (label: string) => (await payments.getWithOwnershipTargets(SCHOOL, pay[label], ctx)).payment.receiptNumber!;
    const want: Record<string, [string, string]> = {
      openingOnly: ['Sunita Rai', 'Previous balance'],
      mixed: ['Bikash Thapa', 'INV-2083-0101 + Previous balance'],
      family: ['Asha Gurung, Anil Gurung', '2 invoices'],
      siblingsOpening: ['Asha Gurung, Anil Gurung', '2 previous balances'],
      plain: ['Ramesh Shrestha', 'INV-2083-0104'],
      voidedOpening: ['Sunita Rai', 'Previous balance'],
      refunded: ['Ramesh Shrestha', 'INV-2083-0104'],
    };
    expect(rows).toHaveLength(Object.keys(want).length);
    for (const [label, [student, invoiceCell]] of Object.entries(want)) {
      expect(cells[await byReceipt(label)]).toMatchObject({ student, invoiceCell });
    }
  });

  it('receipt JSON and PDF name the same students and invoice as the list, for every completed shape', async () => {
    const want: Record<string, { studentName: string; invoiceNumber: string; lines: string[] }> = {
      openingOnly: { studentName: 'Sunita Rai', invoiceNumber: 'Previous balance', lines: ['Previous balance — Sunita Rai'] },
      mixed: {
        studentName: 'Bikash Thapa', invoiceNumber: 'INV-2083-0101',
        lines: ['Invoice INV-2083-0101 — Bikash Thapa', 'Previous balance — Bikash Thapa'],
      },
      family: {
        studentName: 'Asha Gurung, Anil Gurung', invoiceNumber: '2 invoices',
        lines: ['Invoice INV-2083-0102 — Asha Gurung', 'Invoice INV-2083-0103 — Anil Gurung'],
      },
      siblingsOpening: {
        studentName: 'Asha Gurung, Anil Gurung', invoiceNumber: 'Previous balance',
        lines: ['Previous balance — Asha Gurung', 'Previous balance — Anil Gurung'],
      },
      plain: { studentName: 'Ramesh Shrestha', invoiceNumber: 'INV-2083-0104', lines: ['Tuition'] },
    };
    const render = jest.spyOn(receiptRenderer, 'renderReceiptToPdfBuffer');
    const list = byLabel((await payments.listBySchool(SCHOOL, ctx, { limit: 50 })).items);
    for (const [label, w] of Object.entries(want)) {
      const json = await payments.getReceipt(SCHOOL, pay[label], ctx);
      expect({ studentName: json.studentName, invoiceNumber: json.invoiceNumber, lines: json.lineItems.map(l => l.description) }).toEqual(w);
      expect(json.studentName).toBe(list[label].studentName);

      render.mockClear();
      const pdf = await payments.getReceiptPdf(SCHOOL, pay[label], ctx);
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
      const doc = receiptRenderer.buildReceiptDocumentData(render.mock.calls[0][0]);
      expect({ studentName: doc.studentName, invoiceNumber: doc.invoiceNumber }).toEqual({ studentName: w.studentName, invoiceNumber: w.invoiceNumber });
      expect(doc.lineItems.map(l => l.description)).toEqual(w.lines);
    }
    render.mockRestore();
  });

  it('the books hold for every student', async () => {
    for (const s of Object.values(S)) {
      await assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: s.id });
    }
  });
});
