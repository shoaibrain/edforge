/**
 * Sprint 11 Phase 2 — server-side search and filled filter pages on the
 * finance lists (accounts, invoices, payments, agreements), and receipts for
 * voided and refunded payments, against DynamoDB Local with the real finance
 * services. Only the identity and events edges are stubbed.
 *
 * Every search here is paged to the end and compared with the ground truth:
 * no row dropped, none repeated, `hasMore` always with a cursor.
 *
 * Run:
 *   cd server/application
 *   LOCALSTACK_ENDPOINT=http://localhost:8000 npm run test:integration -- finance-search
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { BadRequestException } from '@nestjs/common';
import { receiptSchema } from '@aibrains/shared-types';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { createInvoiceEntity, type InvoiceEntity } from '../../microservices/finance/src/common/entities/invoice.entity';
import { createBillingAccountEntity } from '../../microservices/finance/src/common/entities/billing-account.entity';
import { localIsoDate } from '../../microservices/finance/src/common/utils/local-date.util';
import * as receiptRenderer from '../../microservices/finance/src/payments/receipt-pdf.renderer';
import type { StudentDirectoryEntry } from '../../microservices/finance/src/common/services/identity-client.service';
import { clearAccountNamesCache } from '../../microservices/finance/src/common/search/finance-search';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';
import { names } from './realistic-names';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-search-${Date.now()}`;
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
const BULK = names(600, 7).map((n, i) => ({
  id: `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  name: `${n.first} ${n.last}`,
  number: `SN-${String(i).padStart(4, '0')}`,
}));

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

function draftInvoice(student: { id: string; name: string; grade?: string }, accountId: string, invoiceNumber: string, amount: number): InvoiceEntity {
  return createInvoiceEntity(TENANT, SCHOOL, {
    invoiceNumber, studentAccountId: accountId, studentId: student.id, studentName: student.name,
    schoolName: 'Old School Name', academicYear: '2083',
    lineItems: [{ id: 'li', feeStructureId: 'fs', description: 'Tuition', amount, quantity: 1, discount: 0, taxRate: 0, taxAmount: 0, total: amount } as any],
    subtotal: amount, taxTotal: 0, discountTotal: 0, grandTotal: amount,
    dueDate: '2026-12-15', issuedDate: localIsoDate(STUB_TIME_ZONE), status: 'draft', currency: 'NPR',
    gradeLevel: student.grade ?? '3', gradeLevelResolutionStatus: 'resolved',
  }, ctx.userId);
}

/** Every page of `read` from the first, asserting the paging invariants. */
async function drain<T>(read: (cursor?: string) => Promise<{ items: T[]; lastEvaluatedKey?: string; hasMore: boolean }>): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const page = await read(cursor);
    all.push(...page.items);
    if (page.hasMore) expect(page.lastEvaluatedKey).toBeDefined();
    if (!page.hasMore) return all;
    cursor = page.lastEvaluatedKey;
  }
  throw new Error('did not terminate');
}

describe('finance search and filled pages against local DynamoDB', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let payments: PaymentsService;
  let invoices: InvoicesService;
  let accounts: StudentAccountsService;
  let directory: Map<string, StudentDirectoryEntry>;
  const inv: Record<string, InvoiceEntity> = {};
  const pay: Record<string, string> = {};
  const receipts: Record<string, string> = {};
  const bulkInvoiceStudents: string[] = [];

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

    directory = new Map<string, StudentDirectoryEntry>([
      ...Object.values(S).map(s => [s.id, { fullName: s.name, gradeLevel: s.grade }] as const),
      ...BULK.map(s => [s.id, { fullName: s.name, studentNumber: s.number }] as const),
    ]);
    const identity = financeIdentityStub({
      getSchoolName: jest.fn().mockResolvedValue('Renamed School'),
      getBranding: jest.fn().mockResolvedValue({ branding: null, urls: undefined }),
      getCurrentTemplate: jest.fn().mockResolvedValue({ templateConfig: RECEIPT_TEMPLATE, source: 'persisted' }),
      getStudentDirectoryBySchool: jest.fn(async () => directory),
    });
    accounts = new StudentAccountsService(ddb, identity);
    invoices = new InvoicesService(ddb, financeEventsStub(), identity, { getSettings: jest.fn().mockResolvedValue(null) } as any,
      { nextInvoiceNumber: jest.fn() } as any, { getByIds: jest.fn().mockResolvedValue([]) } as any, accounts, { optimize: jest.fn(async (u: any) => u) } as any);
    let r = 0;
    payments = new PaymentsService(ddb, financeEventsStub(), { nextReceiptNumber: jest.fn(async () => `RCP-SCH-2611-${String(++r).padStart(4, '0')}`) } as any,
      invoices, accounts, {} as any, {} as any, identity, { optimize: jest.fn(async (u: any) => u) } as any);

    // 600 accounts with realistic names, written directly; every third gets an invoice.
    const bulkRows: Record<string, unknown>[] = [];
    BULK.forEach((s, i) => {
      const account = createBillingAccountEntity(TENANT, SCHOOL, s.id, s.name, ctx.userId) as any;
      if (i % 4 === 0) account.balance = 1000 + i;
      bulkRows.push(account);
      if (i % 3 === 0) {
        bulkRows.push(draftInvoice(s, account.accountId, `INV-SCH-2611-${String(1000 + i)}`, 500) as any);
        bulkInvoiceStudents.push(s.id);
      }
    });
    for (let i = 0; i < bulkRows.length; i += 25) {
      await doc.send(new BatchWriteCommand({ RequestItems: { [TABLE]: bulkRows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) } }));
    }

    const acct: Record<string, any> = {};
    for (const [k, s] of Object.entries(S)) acct[k] = await accounts.getOrCreate(SCHOOL, s.id, s.name, ctx);
    for (const k of ['sunita', 'bikash', 'asha', 'anil']) {
      await accounts.setOpeningBalance(SCHOOL, acct[k].accountId, 5000, '2026-04-14', 'Brought forward', ctx);
    }
    const numbers = { bikash: 'INV-2083-0101', asha: 'INV-2083-0102', anil: 'INV-2083-0103', ramesh: 'INV-2083-0104' };
    const amounts = { bikash: 2000, asha: 1500, anil: 1500, ramesh: 2000 };
    for (const k of ['bikash', 'asha', 'anil', 'ramesh'] as const) {
      const draft = draftInvoice(S[k], acct[k].accountId, numbers[k], amounts[k]);
      await doc.send(new PutCommand({ TableName: TABLE, Item: draft }));
      await invoices.issue(SCHOOL, draft.invoiceId, ctx);
      inv[k] = (await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: draft.entityKey } }))).Item as InvoiceEntity;
    }

    const record = async (label: string, dto: Record<string, unknown>) => {
      const p = await payments.recordManualPayment(SCHOOL, dto as any, ctx);
      pay[label] = p.id;
      receipts[label] = p.receiptNumber!;
    };
    await record('openingOnly', {
      applications: [{ targetType: 'opening_balance', studentId: S.sunita.id, amount: 1200 }],
      gateway: 'cash', amount: 1200, idempotencyKey: randomUUID(),
    });
    await record('mixed', { invoiceId: inv.bikash.invoiceId, gateway: 'cash', amount: 3000, idempotencyKey: randomUUID() });
    await record('family', {
      applications: [{ invoiceId: inv.asha.invoiceId, amount: 1500 }, { invoiceId: inv.anil.invoiceId, amount: 1500 }],
      gateway: 'cheque', amount: 3000, idempotencyKey: randomUUID(),
    });
    await record('siblingsOpening', {
      applications: [
        { targetType: 'opening_balance', studentId: S.asha.id, amount: 700 },
        { targetType: 'opening_balance', studentId: S.anil.id, amount: 800 },
      ],
      gateway: 'cash', amount: 1500, idempotencyKey: randomUUID(),
    });
    await record('plain', { invoiceId: inv.ramesh.invoiceId, gateway: 'cash', amount: 600 });
    await record('voidedOpening', {
      applications: [{ targetType: 'opening_balance', studentId: S.sunita.id, amount: 300 }],
      gateway: 'cash', amount: 300, idempotencyKey: randomUUID(),
    });
    await payments.voidPayment(SCHOOL, pay.voidedOpening, 'keyed twice', ctx);
    await record('refunded', { invoiceId: inv.ramesh.invoiceId, gateway: 'cash', amount: 400 });
    await payments.refund(SCHOOL, pay.refunded, { amount: 400, reason: 'overpaid', idempotencyKey: randomUUID() } as any, ctx);
    await record('partlyRefunded', { invoiceId: inv.ramesh.invoiceId, gateway: 'cash', amount: 500 });
    await payments.refund(SCHOOL, pay.partlyRefunded, { amount: 100, reason: 'overpaid', idempotencyKey: randomUUID() } as any, ctx);

    // Bikash has transferred out: the roster no longer lists him, his finance records stay.
    directory.delete(S.bikash.id);
    clearAccountNamesCache();
  }, 120_000);

  afterAll(async () => {
    try {
      await raw?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    raw?.destroy();
  });

  const label = (id: string) => Object.entries(pay).find(([, p]) => p === id)?.[0] ?? id;
  const matching = (term: string) => [...Object.values(S), ...BULK].filter(s => s.name.toLowerCase().includes(term)).map(s => s.id);

  describe('student accounts', () => {
    it.each(['thapa', 'rai', 'sh', 'sita'])('search %s paged at 20 returns every matching account once', async (term) => {
      const rows = await drain(c => accounts.list(SCHOOL, ctx, { search: term, limit: 20, cursor: c }));
      const ids = rows.map(a => a.studentId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(new Set(ids)).toEqual(new Set(matching(term)));
    });

    it('matches a student number and is case- and diacritic-insensitive', async () => {
      expect((await accounts.list(SCHOOL, ctx, { search: 'sn-0042' })).items.map(a => a.studentId)).toEqual([BULK[42].id]);
      const plain = await drain(c => accounts.list(SCHOOL, ctx, { search: 'GURUNG', limit: 7, cursor: c }));
      const accented = await drain(c => accounts.list(SCHOOL, ctx, { search: 'gūrung', limit: 7, cursor: c }));
      expect(accented.map(a => a.studentId)).toEqual(plain.map(a => a.studentId));
    });

    it('hasOutstandingBalance fills every page (no sparse pages) and pages to the ground truth', async () => {
      // Plus all five named students: four owe a previous balance, Ramesh an invoice.
      const truth = BULK.filter((_, i) => i % 4 === 0).length + 5;
      let sparse = 0;
      const rows = await drain(async c => {
        const page = await accounts.list(SCHOOL, ctx, { hasOutstandingBalance: true, limit: 25, cursor: c });
        if (page.hasMore && page.items.length < 25) sparse++;
        return page;
      });
      expect(rows).toHaveLength(truth);
      expect(sparse).toBe(0);
    });
  });

  describe('invoices', () => {
    it('a name search pages through every matching student invoice', async () => {
      const want = new Set(bulkInvoiceStudents.filter(id => matching('thapa').includes(id)));
      if (matching('thapa').includes(S.bikash.id)) want.add(S.bikash.id);
      const rows = await drain(c => invoices.list(SCHOOL, ctx, { search: 'thapa', limit: 10, cursor: c }));
      expect(new Set(rows.map(i => i.id)).size).toBe(rows.length);
      expect(new Set(rows.map(i => i.studentId))).toEqual(want);
    });

    it('an invoice number search is one exact hit, prefix included', async () => {
      const exact = await invoices.list(SCHOOL, ctx, { search: 'inv-2083-0104' });
      expect(exact.items.map(i => i.invoiceNumber)).toEqual(['INV-2083-0104']);
      const prefix = await drain(c => invoices.list(SCHOOL, ctx, { search: 'INV-2083-01', limit: 2, cursor: c }));
      expect(prefix.map(i => i.invoiceNumber).sort()).toEqual(['INV-2083-0101', 'INV-2083-0102', 'INV-2083-0103', 'INV-2083-0104']);
    });
  });

  describe('a roster that changes', () => {
    it('a transferred-out student is still found by name, on every list', async () => {
      expect((await accounts.list(SCHOOL, ctx, { search: 'bikash thapa' })).items.map(a => a.studentId)).toEqual([S.bikash.id]);
      expect(matching('bikash thapa')).toEqual([S.bikash.id]);
      expect((await invoices.list(SCHOOL, ctx, { search: 'bikash thapa' })).items.map(i => i.invoiceNumber)).toEqual(['INV-2083-0101']);
      expect((await payments.listBySchool(SCHOOL, ctx, { search: 'bikash thapa' })).items.map(p => label(p.id))).toEqual(['mixed']);
    });

    it('a matching student admitted before the cursor between pages: nothing skipped, nothing repeated', async () => {
      const first = await accounts.list(SCHOOL, ctx, { search: 'thapa', limit: 10 });
      const added = '30000000-0000-4000-8000-000000000001';
      directory.set(added, { fullName: 'Aaa Thapa' });
      const acct = await accounts.getOrCreate(SCHOOL, added, 'Aaa Thapa', ctx);
      try {
        const rest = await drain(c => accounts.list(SCHOOL, ctx, { search: 'thapa', limit: 10, cursor: c ?? first.lastEvaluatedKey }));
        const ids = [...first.items, ...rest].map(a => a.studentId);
        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(ids)).toEqual(new Set(matching('thapa')));
      } finally {
        directory.delete(added);
        expect(acct.studentId).toBe(added);
      }
    });
  });

  describe('payments', () => {
    const search = async (term: string, extra: Record<string, unknown> = {}) =>
      (await drain(c => payments.listBySchool(SCHOOL, ctx, { search: term, limit: 2, cursor: c, ...extra }))).map(p => label(p.id));

    it('a name finds previous-balance, family and sibling payments, each once', async () => {
      expect((await search('sunita')).sort()).toEqual(['openingOnly', 'voidedOpening']);
      expect((await search('gurung')).sort()).toEqual(['family', 'siblingsOpening']);
      expect(await search('bikash')).toEqual(['mixed']);
      expect((await search('shrestha')).sort()).toEqual(['partlyRefunded', 'plain', 'refunded']);
    });

    it('a receipt number is an exact hit; an invoice number finds the payments on it', async () => {
      expect(await search(receipts.family)).toEqual(['family']);
      expect(await search(receipts.family.toLowerCase())).toEqual(['family']);
      expect((await search('INV-2083-0104')).sort()).toEqual(['partlyRefunded', 'plain', 'refunded']);
      expect(await search('INV-2083-0102')).toEqual(['family']);
    });

    it('an invoice-number search pages past the first invoices instead of stopping', async () => {
      // 200 matching invoices, none paid: every page is a cursor to the next invoices, then the end.
      let pages = 0;
      const none = await drain(async c => {
        pages++;
        const page = await payments.listBySchool(SCHOOL, ctx, { search: 'INV-SCH-2611', limit: 5, cursor: c });
        if (page.hasMore) expect(page.partial).toBe(true);
        return page;
      });
      expect(none).toEqual([]);
      expect(pages).toBeGreaterThanOrEqual(10);
      expect((await search('INV-2083')).sort()).toEqual(['family', 'mixed', 'partlyRefunded', 'plain', 'refunded']);
    });

    it('a status filter fills its page from the whole list (Refunded shows every refunded payment)', async () => {
      const refunded = await drain(c => payments.listBySchool(SCHOOL, ctx, { status: 'refunded', limit: 1, cursor: c }));
      expect(refunded.map(p => label(p.id))).toEqual(['refunded']);
      expect(await search('shrestha', { status: 'refunded' })).toEqual(['refunded']);
    });

    it('a tampered cursor is a 400, never a DynamoDB error', async () => {
      const first = await payments.listBySchool(SCHOOL, ctx, { limit: 1 });
      const key = JSON.parse(Buffer.from(first.lastEvaluatedKey!, 'base64').toString());
      const extra = Buffer.from(JSON.stringify({ ...key, extra: 'x' })).toString('base64');
      await expect(payments.listBySchool(SCHOOL, ctx, { limit: 1, cursor: extra })).rejects.toBeInstanceOf(BadRequestException);
      const walk = (await payments.listBySchool(SCHOOL, ctx, { search: 'gurung', limit: 1 })).lastEvaluatedKey!;
      const bad = Buffer.from(JSON.stringify({ w: 1, i: -1 })).toString('base64');
      expect(walk).toBeDefined();
      await expect(payments.listBySchool(SCHOOL, ctx, { search: 'gurung', cursor: bad })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('receipts of voided and refunded payments', () => {
    it('the JSON receipt carries the state, and the current school name', async () => {
      const voided = await payments.getReceipt(SCHOOL, pay.voidedOpening, ctx);
      expect(voided).toMatchObject({ status: 'cancelled', voidReason: 'keyed twice', schoolName: 'Renamed School' });
      expect(voided.voidedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const refunded = await payments.getReceipt(SCHOOL, pay.refunded, ctx);
      expect(refunded).toMatchObject({ status: 'refunded', refundedAmount: 400, schoolName: 'Renamed School' });
      const partly = await payments.getReceipt(SCHOOL, pay.partlyRefunded, ctx);
      expect(partly).toMatchObject({ status: 'partially_refunded', refundedAmount: 100 });
      const plain = await payments.getReceipt(SCHOOL, pay.plain, ctx);
      expect(plain).toMatchObject({ status: 'completed', schoolName: 'Renamed School' });
      for (const r of [voided, refunded, partly, plain]) expect(() => receiptSchema.parse(r)).not.toThrow();
    });

    it('the PDF renders, watermarked by state', async () => {
      const spy = jest.spyOn(receiptRenderer, 'renderReceiptToPdfBuffer');
      for (const k of ['voidedOpening', 'refunded', 'partlyRefunded']) {
        const pdf = await payments.getReceiptPdf(SCHOOL, pay[k], ctx);
        expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      }
      const statuses = spy.mock.calls.map(([input]) => receiptRenderer.buildReceiptDocumentData(input).status);
      expect(statuses).toEqual(['voided', 'refunded', 'paid']);
      spy.mockRestore();
    }, 60_000);
  });
});
