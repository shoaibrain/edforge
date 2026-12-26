/**
 * DashboardService Spec — pagination regression (2026-05-24 hotfix)
 *
 * **Bug being locked down:** finance/dashboard/payments/invoices services
 * all had `JSON.parse(result.lastEvaluatedKey)` in their multi-page
 * fetch loops. The DDB client wrapper base64-encodes
 * `LastEvaluatedKey` (see `finance/.../dynamodb-client.service.ts:144`
 * + the contract on `pagination.dto.ts:23`), so calling `JSON.parse`
 * directly on the encoded string throws a SyntaxError as soon as
 * pagination actually fires.
 *
 * **Why the bug surfaced 2026-05-24, not earlier:** the bug only fires
 * when `lastEvaluatedKey` is set, which happens once a (gsi1pk, prefix)
 * scope exceeds the configured page size (500 in dashboard, 1000 in
 * payments/invoices CSV streams). `dev-pabson-primary` (tenant
 * `21aea5da…`) accumulated enough INVOICE+PAYMENT rows after provisioning
 * 2026-05-08 to finally cross the boundary; up until then `lastEvaluatedKey`
 * was always undefined and the broken branch never ran.
 *
 * **Regression guard:** mock `queryGSI` to return a base64-encoded
 * cursor on the first call. Assert the SECOND call to `queryGSI`
 * receives the DECODED object as `exclusiveStartKey` (parameter
 * position 11 in the wrapper's signature) — i.e., the loop did NOT
 * pass the raw base64 string through.
 */

import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { DashboardService } from './dashboard.service';
import type { RequestContext } from '../common/entities/base.entity';

type AnyArgs = unknown[];

const TENANT = 'tttttttt-tttt-tttt-tttt-tttttttttttt';
const SCHOOL = 'ssssssss-ssss-ssss-ssss-ssssssssssss';
const CTX: RequestContext = {
  userId: 'u',
  tenantId: TENANT,
  email: 'e@example.com',
  role: 'TenantAdmin',
  jwtToken: 'jwt',
};

/**
 * Encode a sample LastEvaluatedKey the same way the DDB wrapper does.
 * This mirrors `Buffer.from(JSON.stringify(key)).toString('base64')`.
 */
function encodeCursor(key: Record<string, string>): string {
  return Buffer.from(JSON.stringify(key)).toString('base64');
}

function makeMockDdb() {
  return {
    getClient: jest
      .fn<(...args: AnyArgs) => Promise<unknown>>()
      .mockResolvedValue({}),
    queryGSI: jest
      .fn<(...args: AnyArgs) => Promise<{ items: unknown[]; lastEvaluatedKey?: string; hasMore: boolean }>>()
      .mockResolvedValue({ items: [], hasMore: false }),
    writeStamp: jest
      .fn<(...args: AnyArgs) => Promise<{ revision: number; busyUntil: number } | null>>()
      .mockResolvedValue({ revision: 1, busyUntil: 0 }),
  };
}

describe('DashboardService.fetchAllEntities — base64 cursor decode (hotfix 2026-05-24)', () => {
  let ddb: ReturnType<typeof makeMockDdb>;
  let service: DashboardService;

  beforeEach(() => {
    ddb = makeMockDdb();
    service = new DashboardService(ddb as never);
  });

  const invoice = { entityType: 'INVOICE', invoiceId: 'i-1', schoolId: SCHOOL, studentId: 's-1', status: 'issued', dueDate: '2020-01-01', issuedDate: '2020-01-01', grandTotal: 800, amountPaid: 0, amountDue: 800, lineItems: [], isActive: true };
  const paid = { ...invoice, status: 'partially_paid', amountPaid: 100, amountDue: 700 };
  const serve = (row: () => unknown) =>
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => ({ items: args[3] === 'INVOICE' ? [row()] : [], hasMore: false }));

  it('holds a summary only while nothing has been written since', async () => {
    let row = invoice;
    serve(() => row);
    expect((await service.getSummary(SCHOOL, CTX)).overdue).toBe(800);
    await service.getSummary(SCHOOL, CTX);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(4);

    row = paid;
    ddb.writeStamp.mockResolvedValue({ revision: 2, busyUntil: Date.now() });
    expect((await service.getSummary(SCHOOL, CTX)).overdue).toBe(700);
  });

  it('holds nothing worked out just after a write, while the index may still trail it', async () => {
    ddb.writeStamp.mockResolvedValue({ revision: 2, busyUntil: Date.now() });
    let row = invoice;
    serve(() => row);
    await service.getSummary(SCHOOL, CTX);
    row = paid;
    expect((await service.getSummary(SCHOOL, CTX)).overdue).toBe(700);
  });

  it('holds nothing when the stamp cannot be read', async () => {
    ddb.writeStamp.mockResolvedValue(null);
    serve(() => invoice);
    await service.getSummary(SCHOOL, CTX);
    await service.getSummary(SCHOOL, CTX);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(8);
  });

  it('single-page result (no cursor) — no JSON.parse runs; happy path stays clean', async () => {
    // Both fetchAllEntities calls (INVOICE + PAYMENT) return empty pages.
    ddb.queryGSI.mockResolvedValue({ items: [], hasMore: false });

    await expect(service.getSummary(SCHOOL, CTX)).resolves.toBeDefined();
    // INVOICE + PAYMENT + (FB-5.5) AGREEMENT#active# + (FIN-2) BILLING_ACCOUNT
    expect(ddb.queryGSI).toHaveBeenCalledTimes(4);
  });

  it('multi-page result — second queryGSI call receives the DECODED cursor, not the raw base64 string', async () => {
    const sampleCursor = {
      gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`,
      entityKey: 'INVOICE#some-uuid',
    };
    const encoded = encodeCursor(sampleCursor);

    // INVOICE prefix: first call yields a cursor, second call clears it.
    // PAYMENT prefix: single page (no cursor).
    let invoiceCall = 0;
    let paymentCall = 0;
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      const prefix = args[3] as string;
      if (prefix === 'INVOICE') {
        invoiceCall += 1;
        if (invoiceCall === 1) {
          return { items: [], lastEvaluatedKey: encoded, hasMore: true };
        }
        return { items: [], hasMore: false };
      }
      paymentCall += 1;
      return { items: [], hasMore: false };
    });

    await expect(service.getSummary(SCHOOL, CTX)).resolves.toBeDefined();

    // Find the second INVOICE call and inspect its exclusiveStartKey arg.
    const invoiceCalls = ddb.queryGSI.mock.calls.filter((c) => c[3] === 'INVOICE');
    expect(invoiceCalls).toHaveLength(2);
    const secondInvoiceCall = invoiceCalls[1];
    // queryGSI signature (per finance/dynamodb-client.service.ts):
    //   (client, indexName, pkValue, skValue?, skOperator?, filterExpression?,
    //    expressionAttributeValues?, expressionAttributeNames?, limit?,
    //    scanIndexForward?, exclusiveStartKey?)
    // exclusiveStartKey is the LAST positional argument (index 10).
    const exclusiveStartKey = secondInvoiceCall[10];
    expect(exclusiveStartKey).toEqual(sampleCursor);
    // Guard against the regression: the raw base64 string must NOT be passed through.
    expect(exclusiveStartKey).not.toEqual(encoded);
    expect(typeof exclusiveStartKey).toBe('object');
  });

  it('DOES NOT throw SyntaxError when DDB pagination cursor is returned (the original bug)', async () => {
    // The bug manifested as `SyntaxError: Unexpected token 'e', "eyJ…" is not valid JSON`
    // because JSON.parse ran on a base64-encoded string starting with 'eyJ'.
    // Verify the decode round-trip survives a realistic encoded cursor.
    const realisticCursor = {
      gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`,
      entityKey: 'INVOICE#11111111-1111-1111-1111-111111111111',
      gsi1sk: 'INVOICE#2026-04-15#11111111-1111-1111-1111-111111111111',
    };
    let invoiceCall = 0;
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      const prefix = args[3] as string;
      if (prefix === 'INVOICE') {
        invoiceCall += 1;
        if (invoiceCall === 1) {
          return { items: [], lastEvaluatedKey: encodeCursor(realisticCursor), hasMore: true };
        }
      }
      return { items: [], hasMore: false };
    });

    await expect(service.getSummary(SCHOOL, CTX)).resolves.toBeDefined();
  });
});

/**
 * EPIC-FB FB-0.1(d) + FB-0.3(b) — aggregation semantics.
 *
 * FB-0.1(d): `overdue` figures = stored-overdue + past-due partially_paid
 * (the sweep no longer erases the partial signal), while partially_paid
 * remains its own count; the overlap is surfaced as `pastDuePartiallyPaid`.
 *
 * FB-0.3(b): drafts are excluded from headline money figures by default
 * (`excludeDrafts` default TRUE); `excludeDrafts=false` folds them back in;
 * `draftTotals` reports draft exposure explicitly either way.
 */
function makeInvoiceItem(overrides: Record<string, unknown> = {}) {
  return {
    entityType: 'INVOICE',
    invoiceId: `inv-${Math.random().toString(36).slice(2, 8)}`,
    invoiceNumber: 'INV-001-2606-0001',
    studentName: 'Test Student',
    academicYear: '2025-2026',
    lineItems: [],
    grandTotal: 1000,
    amountPaid: 0,
    amountDue: 1000,
    status: 'issued',
    dueDate: '2099-12-31',
    issuedDate: '2026-06-01',
    createdAt: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function mockInvoicePage(
  ddb: ReturnType<typeof makeMockDdb>,
  invoices: unknown[],
  agreements: unknown[] = [],
) {
  ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
    const prefix = args[3] as string;
    if (prefix === 'INVOICE') return { items: invoices, hasMore: false };
    // FB-5.5 — stored-active agreement rows for the coverage tile.
    if (prefix === 'AGREEMENT#active#') return { items: agreements, hasMore: false };
    return { items: [], hasMore: false }; // PAYMENT page
  });
}

describe('DashboardService — FB-0.1(d) overdue exposure includes past-due partials', () => {
  let ddb: ReturnType<typeof makeMockDdb>;
  let service: DashboardService;

  beforeEach(() => {
    ddb = makeMockDdb();
    service = new DashboardService(ddb as never);
  });

  it('overdue amount and count cover the same invoices; each invoice sits in one bucket (#1502)', async () => {
    mockInvoicePage(ddb, [
      makeInvoiceItem({ status: 'overdue', dueDate: '2020-01-01', grandTotal: 500, amountDue: 500 }),
      makeInvoiceItem({ status: 'partially_paid', dueDate: '2020-01-01', grandTotal: 1000, amountPaid: 400, amountDue: 600 }),
      makeInvoiceItem({ status: 'partially_paid', dueDate: '2099-12-31', grandTotal: 800, amountPaid: 500, amountDue: 300 }),
      makeInvoiceItem({ status: 'paid', grandTotal: 700, amountPaid: 700, amountDue: 0 }),
    ]);

    const summary = await service.getSummary(SCHOOL, CTX);

    // Money exposure: 500 (stored overdue) + 600 (past-due partial).
    expect(summary.overdue).toBe(1100);
    // Future-due partial is outstanding but NOT overdue.
    expect(summary.outstanding).toBe(500 + 600 + 300);

    // Counts: exclusive buckets that add up to the 4 invoices.
    expect(summary.invoicesByStatus.overdue).toBe(2);
    expect(summary.invoicesByStatus.partially_paid).toBe(1);
    expect(Object.values(summary.invoicesByStatus).reduce((a, b) => a + b, 0)).toBe(4);
    expect(summary.pastDuePartiallyPaid).toEqual({ count: 1, amount: 600 });
  });

  it('an issued invoice past its due date counts as overdue before the nightly sweep flips it (#1502)', async () => {
    mockInvoicePage(ddb, [
      makeInvoiceItem({ status: 'issued', dueDate: '2020-01-01', grandTotal: 500, amountDue: 500 }),
      makeInvoiceItem({ status: 'issued', dueDate: '2099-12-31', grandTotal: 500, amountDue: 500 }),
    ]);
    const summary = await service.getSummary(SCHOOL, CTX);
    expect(summary.overdue).toBe(500);
    expect(summary.invoicesByStatus.overdue).toBe(1);
    expect(summary.invoicesByStatus.issued).toBe(1);
  });

  it('no past-due partials → pastDuePartiallyPaid zeroed and overdue = stored overdue only', async () => {
    mockInvoicePage(ddb, [
      makeInvoiceItem({ status: 'overdue', dueDate: '2020-01-01', amountDue: 250, grandTotal: 250 }),
      makeInvoiceItem({ status: 'partially_paid', dueDate: '2099-12-31', amountPaid: 100, amountDue: 900 }),
    ]);

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.overdue).toBe(250);
    expect(summary.invoicesByStatus.overdue).toBe(1);
    expect(summary.pastDuePartiallyPaid).toEqual({ count: 0, amount: 0 });
  });
});

describe('DashboardService — credits are netted out of invoiced (FIN-5.5)', () => {
  it('4,000 invoice, 1,000 credited, 3,000 paid → 100% collected, nothing outstanding', async () => {
    const ddb = makeMockDdb();
    const service = new DashboardService(ddb as never);
    mockInvoicePage(ddb, [
      makeInvoiceItem({ status: 'paid', grandTotal: 4000, amountCredited: 1000, amountPaid: 3000, amountDue: 0, gradeLevel: '5' }),
    ]);

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.totalInvoiced).toBe(3000);
    expect(summary.collectionRate).toBe(100);
    expect(summary.outstanding).toBe(0);
    expect(summary.byGradeLevel).toEqual([expect.objectContaining({ gradeLevel: '5', totalInvoiced: 3000, outstanding: 0 })]);
  });

  it('a part-credited, part-paid invoice: outstanding is what is still due', async () => {
    const ddb = makeMockDdb();
    const service = new DashboardService(ddb as never);
    mockInvoicePage(ddb, [
      makeInvoiceItem({ status: 'partially_paid', dueDate: '2099-12-31', grandTotal: 4000, amountCredited: 1000, amountPaid: 1500, amountDue: 1500 }),
    ]);

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.totalInvoiced).toBe(3000);
    expect(summary.collectionRate).toBe(50);
    expect(summary.outstanding).toBe(1500);
  });
});

describe('DashboardService — FB-0.3(b) excludeDrafts (default TRUE) + draftTotals', () => {
  let ddb: ReturnType<typeof makeMockDdb>;
  let service: DashboardService;

  const fixtures = [
    makeInvoiceItem({ status: 'draft', grandTotal: 1000, amountDue: 1000, dueDate: '2020-01-01' }),
    makeInvoiceItem({ status: 'draft', grandTotal: 500, amountDue: 500 }),
    makeInvoiceItem({ status: 'issued', grandTotal: 2000, amountDue: 2000 }),
    makeInvoiceItem({ status: 'paid', grandTotal: 700, amountPaid: 700, amountDue: 0 }),
  ];

  beforeEach(() => {
    ddb = makeMockDdb();
    service = new DashboardService(ddb as never);
    mockInvoicePage(ddb, fixtures);
  });

  it('default (no filter) → drafts excluded from money figures; draftTotals + status count still present', async () => {
    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.totalInvoiced).toBe(2700); // issued 2000 + paid 700
    expect(summary.outstanding).toBe(2000);
    // Past-due DRAFT is never overdue exposure.
    expect(summary.overdue).toBe(0);
    expect(summary.invoicesByStatus.draft).toBe(2);
    expect(summary.draftTotals).toMatchObject({ count: 2, amount: 1500 });
    expect(summary.draftTotals.byRun.reduce((n, r) => n + r.count, 0)).toBe(2);
    expect(summary.draftTotals.byRun.reduce((n, r) => n + r.amount, 0)).toBe(1500);
  });

  it('excludeDrafts=true explicitly → identical to the default', async () => {
    const summary = await service.getSummary(SCHOOL, CTX, { excludeDrafts: true });

    expect(summary.totalInvoiced).toBe(2700);
    expect(summary.outstanding).toBe(2000);
    expect(summary.draftTotals).toMatchObject({ count: 2, amount: 1500 });
  });

  it('excludeDrafts=false → drafts fold back into totalInvoiced + outstanding (draft-inclusive view)', async () => {
    const summary = await service.getSummary(SCHOOL, CTX, { excludeDrafts: false });

    expect(summary.totalInvoiced).toBe(2700 + 1500);
    expect(summary.outstanding).toBe(2000 + 1500);
    expect(summary.overdue).toBe(0);          // still never overdue exposure
    expect(summary.invoicesByStatus.draft).toBe(2);
    expect(summary.draftTotals).toMatchObject({ count: 2, amount: 1500 });
  });

  it('each excludeDrafts state answers its own figures', async () => {
    const excluded = await service.getSummary(SCHOOL, CTX);
    const included = await service.getSummary(SCHOOL, CTX, { excludeDrafts: false });
    const excludedAgain = await service.getSummary(SCHOOL, CTX, { excludeDrafts: true });

    expect(excluded.totalInvoiced).toBe(2700);
    expect(included.totalInvoiced).toBe(4200);
    expect(excludedAgain.totalInvoiced).toBe(2700);
  });
});

/**
 * EPIC-FB FB-5.5 — agreementCoverage tile.
 *
 * `studentsCovered` / `activeAgreements`: ONE school-scoped GSI1 query on
 * the AGREEMENT#active# sk prefix, then a lazy-expiry re-check
 * (effectiveFrom <= today <= effectiveTo, isActive) — stored status is
 * never trusted alone; studentsCovered = distinct union of the rows'
 * studentIds snapshots.
 *
 * `invoicedViaAgreement`: derived from the SAME invoice rows the existing
 * aggregation pass scans (header agreementId present) — no second scan —
 * and respects the same draft exclusion as the headline figures.
 */
function makeAgreementRow(overrides: Record<string, unknown> = {}) {
  return {
    entityType: 'AGREEMENT',
    agreementId: `agr-${Math.random().toString(36).slice(2, 8)}`,
    schoolId: SCHOOL,
    studentIds: ['stu-1', 'stu-2'],
    status: 'active',
    effectiveFrom: '2020-01-01',
    effectiveTo: '2099-12-31',
    isActive: true,
    ...overrides,
  };
}

describe('DashboardService — FB-5.5 agreementCoverage', () => {
  let ddb: ReturnType<typeof makeMockDdb>;
  let service: DashboardService;

  beforeEach(() => {
    ddb = makeMockDdb();
    service = new DashboardService(ddb as never);
  });

  it('counts live agreements + distinct covered students; stale-active and soft-deleted rows are excluded (lazy expiry)', async () => {
    mockInvoicePage(ddb, [], [
      makeAgreementRow({ studentIds: ['stu-1', 'stu-2'] }),
      // Shares stu-2 → union dedupes.
      makeAgreementRow({ studentIds: ['stu-2', 'stu-3'] }),
      // Stored-active but past effectiveTo → stale pointer, never counted.
      makeAgreementRow({ studentIds: ['stu-9'], effectiveTo: '2020-12-31' }),
      // Not yet effective.
      makeAgreementRow({ studentIds: ['stu-8'], effectiveFrom: '2098-01-01' }),
      // Soft-deleted.
      makeAgreementRow({ studentIds: ['stu-7'], isActive: false }),
    ]);

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.agreementCoverage.activeAgreements).toBe(2);
    expect(summary.agreementCoverage.studentsCovered).toBe(3);
  });

  it('invoicedViaAgreement aggregates mixed invoices from the existing scan; drafts excluded by default', async () => {
    mockInvoicePage(ddb, [
      makeInvoiceItem({ status: 'issued', grandTotal: 12000, agreementId: 'agr-1' }),
      makeInvoiceItem({ status: 'paid', grandTotal: 8000, amountPaid: 8000, amountDue: 0, agreementId: 'agr-1' }),
      makeInvoiceItem({ status: 'issued', grandTotal: 2000 }), // standard
      makeInvoiceItem({ status: 'draft', grandTotal: 5000, agreementId: 'agr-1' }),
      makeInvoiceItem({ status: 'cancelled', grandTotal: 9000, agreementId: 'agr-1' }),
    ]);

    const summary = await service.getSummary(SCHOOL, CTX);

    // issued 12000 + paid 8000; draft excluded (default), cancelled never.
    expect(summary.agreementCoverage.invoicedViaAgreement).toEqual({
      count: 2,
      amount: 20000,
    });
  });

  it('excludeDrafts=false folds agreement drafts into invoicedViaAgreement (same draft rule as the headline figures)', async () => {
    mockInvoicePage(ddb, [
      makeInvoiceItem({ status: 'issued', grandTotal: 12000, agreementId: 'agr-1' }),
      makeInvoiceItem({ status: 'draft', grandTotal: 5000, agreementId: 'agr-1' }),
      makeInvoiceItem({ status: 'cancelled', grandTotal: 9000, agreementId: 'agr-1' }),
    ]);

    const summary = await service.getSummary(SCHOOL, CTX, { excludeDrafts: false });

    expect(summary.agreementCoverage.invoicedViaAgreement).toEqual({
      count: 2,
      amount: 17000,
    });
  });

  it('zero agreements + zero agreement invoices → all-zero tile (additive back-compat shape)', async () => {
    mockInvoicePage(ddb, [makeInvoiceItem({ status: 'issued', grandTotal: 2000 })]);

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.agreementCoverage).toEqual({
      studentsCovered: 0,
      activeAgreements: 0,
      invoicedViaAgreement: { count: 0, amount: 0 },
    });
  });

  it('agreement fetch failure degrades to zeros — the tile can never take the dashboard down', async () => {
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      const prefix = args[3] as string;
      if (prefix === 'AGREEMENT#active#') throw new Error('GSI throttled');
      if (prefix === 'INVOICE') {
        return {
          items: [makeInvoiceItem({ status: 'issued', grandTotal: 1000, agreementId: 'agr-1' })],
          hasMore: false,
        };
      }
      return { items: [], hasMore: false };
    });

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.agreementCoverage.studentsCovered).toBe(0);
    expect(summary.agreementCoverage.activeAgreements).toBe(0);
    // Invoice-derived figure still works — it never depended on the fetch.
    expect(summary.agreementCoverage.invoicedViaAgreement).toEqual({ count: 1, amount: 1000 });
  });
});

describe('DashboardService — money collected against previous balances', () => {
  const payment = (over: Record<string, unknown>) => ({
    entityType: 'PAYMENT',
    paymentId: `pay-${Math.random().toString(36).slice(2, 8)}`,
    gateway: 'cash',
    status: 'completed',
    paidAt: '2026-06-10T00:00:00Z',
    createdAt: '2026-06-10T00:00:00Z',
    ...over,
  });

  it('reports it beside, never inside, what was collected on invoices', async () => {
    const ddb = makeMockDdb();
    const service = new DashboardService(ddb as never);
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      const prefix = args[3] as string;
      if (prefix === 'INVOICE') {
        return { items: [makeInvoiceItem({ status: 'paid', grandTotal: 2000, amountPaid: 2000, amountDue: 0 })], hasMore: false };
      }
      if (prefix === 'PAYMENT') {
        return {
          items: [
            // 2,000 to the invoice and 1,000 to the family's previous balance
            payment({
              amount: 3000,
              applications: [
                { targetType: 'invoice', invoiceId: 'inv-1', amount: 2000 },
                { targetType: 'opening_balance', amount: 1000 },
              ],
            }),
            // a previous balance paid on its own
            payment({ amount: 500, applications: [{ targetType: 'opening_balance', amount: 500, studentId: 'stu-2' }] }),
            // voided: not money received
            payment({ status: 'cancelled', amount: 700, applications: [{ targetType: 'opening_balance', amount: 700 }] }),
            // recorded before applications existed
            payment({ amount: 100 }),
          ],
          hasMore: false,
        };
      }
      return { items: [], hasMore: false };
    });

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.previousBalanceCollected).toBe(1500);
    expect(summary.totalCollected).toBe(3600);
    expect(summary.collectedPaymentCount).toBe(3);
    expect(summary.collectionRate).toBe(100);
  });
});

describe('DashboardService — money in by payment date, net of refunds (#1500)', () => {
  const pay = (over: Record<string, unknown>) => ({
    entityType: 'PAYMENT',
    paymentId: `pay-${Math.random().toString(36).slice(2, 8)}`,
    gateway: 'cash',
    status: 'completed',
    paidAt: '2026-06-10T04:00:00Z',
    createdAt: '2026-06-10T04:00:00Z',
    amount: 1000,
    refunds: [],
    ...over,
  });
  const serviceWith = (payments: unknown[], invoices: unknown[] = []) => {
    const ddb = makeMockDdb();
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      const prefix = args[3] as string;
      if (prefix === 'PAYMENT') return { items: payments, hasMore: false };
      if (prefix === 'INVOICE') return { items: invoices, hasMore: false };
      return { items: [], hasMore: false };
    });
    return new DashboardService(ddb as never);
  };

  it('nets completed refunds, drops voided and fully refunded payments', async () => {
    const service = serviceWith([
      pay({ amount: 1000 }),
      pay({ amount: 500, status: 'partially_refunded', refunds: [{ status: 'completed', amount: 200 }, { status: 'failed', amount: 100 }] }),
      pay({ amount: 400, status: 'refunded', refunds: [{ status: 'completed', amount: 400 }] }),
      pay({ amount: 300, status: 'cancelled' }),
      pay({ amount: 300, status: 'pending' }),
    ]);
    const summary = await service.getSummary(SCHOOL, CTX);
    expect(summary.totalCollected).toBe(1300);
    expect(summary.collectedPaymentCount).toBe(2);
    expect(summary.monthlyCollections.reduce((n, m) => n + m.collected, 0)).toBe(1300);
  });

  it('is independent of invoice amountPaid and of the invoice posting date', async () => {
    const service = serviceWith(
      [pay({ amount: 700 })],
      [makeInvoiceItem({ status: 'paid', grandTotal: 9000, amountPaid: 9000, amountDue: 0, issuedDate: '2026-01-05', postedDate: '2026-01-05' })],
    );
    const summary = await service.getSummary(SCHOOL, CTX, { from: '2026-06-01', to: '2026-06-30' });
    expect(summary.totalCollected).toBe(700);
  });

  it('ranges by the payment date in the school day, both ends inclusive', async () => {
    const service = serviceWith([
      pay({ amount: 100, paidAt: '2026-05-31T12:00:00Z' }),
      pay({ amount: 200, paidAt: '2026-06-01T00:00:00Z' }),
      pay({ amount: 400, paidAt: '2026-06-30T23:59:00Z' }),
      pay({ amount: 800, paidAt: '2026-07-01T00:00:00Z' }),
    ]);
    const summary = await service.getSummary(SCHOOL, CTX, { from: '2026-06-01', to: '2026-06-30' });
    expect(summary.totalCollected).toBe(600);
    expect(summary.collectedPaymentCount).toBe(2);
  });

  it('names the student and the staff member on recentPayments', async () => {
    const ddb = makeMockDdb();
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      const prefix = args[3] as string;
      if (prefix === 'PAYMENT') {
        return { items: [pay({ invoiceId: 'inv-1', paidBy: 'staff-1', createdBy: 'staff-1' })], hasMore: false };
      }
      if (prefix === 'INVOICE') {
        return { items: [makeInvoiceItem({ invoiceId: 'inv-1', studentId: 'stu-1', studentName: 'Asha Rai', invoiceNumber: 'INV-1' })], hasMore: false };
      }
      return { items: [], hasMore: false };
    });
    const identity = { getTenantTimezone: jest.fn<() => Promise<string>>().mockResolvedValue('Asia/Kathmandu'), getUserDisplayName: jest.fn<() => Promise<string>>().mockResolvedValue('Mina Shrestha') };
    const service = new DashboardService(ddb as never, identity as never);
    const summary = await service.getSummary(SCHOOL, CTX);
    expect(summary.recentPayments[0]).toEqual(expect.objectContaining({ studentName: 'Asha Rai', createdByName: 'Mina Shrestha' }));
  });
});

describe('DashboardService — FIN-2 previous dues still owed', () => {
  it('sums opening balance left on each account, beside and never inside invoiced outstanding', async () => {
    const ddb = makeMockDdb();
    const service = new DashboardService(ddb as never);
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      const prefix = args[3] as string;
      if (prefix === 'INVOICE') {
        return { items: [makeInvoiceItem({ status: 'issued', grandTotal: 2000, amountPaid: 0, amountDue: 2000 })], hasMore: false };
      }
      if (prefix === 'BILLING_ACCOUNT') {
        return {
          items: [
            { entityType: 'BILLING_ACCOUNT', openingBalance: 5000, openingBalanceSettled: 1500 },
            { entityType: 'BILLING_ACCOUNT', openingBalance: 800 },
            { entityType: 'BILLING_ACCOUNT', openingBalance: 300, openingBalanceSettled: 300 },
            { entityType: 'BILLING_ACCOUNT', openingBalance: 100, openingBalanceSettled: 400 },
            { entityType: 'BILLING_ACCOUNT', balance: 900 },
          ],
          hasMore: false,
        };
      }
      return { items: [], hasMore: false };
    });

    const summary = await service.getSummary(SCHOOL, CTX);

    expect(summary.previousBalanceOutstanding).toBe(4300);
    expect(summary.previousBalanceAccounts).toBe(2);
    expect(summary.outstanding).toBe(2000);
  });
});

describe('DashboardService — FIN-8.10 truncation flag and outstanding definition', () => {
  let ddb: ReturnType<typeof makeMockDdb>;
  let service: DashboardService;

  const invoice = (n: number) => ({
    invoiceId: `inv-${n}`,
    status: 'issued',
    grandTotal: 100,
    amountDue: 100,
    amountPaid: 0,
    dueDate: '2099-01-01',
    issuedDate: '2026-11-01',
    createdAt: '2026-11-01T00:00:00Z',
  });

  beforeEach(() => {
    ddb = makeMockDdb();
    service = new DashboardService(ddb as never);
  });

  it('says what outstanding sums, and is not truncated when every row was read', async () => {
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) =>
      args[3] === 'INVOICE' ? { items: [invoice(1)], hasMore: false } : { items: [], hasMore: false },
    );

    const res = await service.getSummary(SCHOOL, CTX);

    expect(res.outstandingSource).toBe('invoices');
    expect(res.outstanding).toBe(100);
    expect(res.truncated).toBe(false);
  });

  it('flags truncated when a read stops at the row ceiling with rows left', async () => {
    const page = Array.from({ length: 500 }, (_, i) => invoice(i));
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) =>
      args[3] === 'INVOICE'
        ? { items: page, lastEvaluatedKey: encodeCursor({ k: 'more' }), hasMore: true }
        : { items: [], hasMore: false },
    );

    const res = await service.getSummary(SCHOOL, CTX);

    expect(res.truncated).toBe(true);
    expect(ddb.queryGSI.mock.calls.filter((c) => c[3] === 'INVOICE')).toHaveLength(60);
  });

  it('is not truncated when the last page lands exactly on the ceiling', async () => {
    const page = Array.from({ length: 500 }, (_, i) => invoice(i));
    let call = 0;
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      if (args[3] !== 'PAYMENT') return { items: [], hasMore: false };
      call++;
      return call < 60
        ? { items: page, lastEvaluatedKey: encodeCursor({ k: String(call) }), hasMore: true }
        : { items: page, hasMore: false };
    });

    const res = await service.getSummary(SCHOOL, CTX);

    expect(res.truncated).toBe(false);
  });

  it('a failed agreement read does not mark the summary truncated', async () => {
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => {
      if (args[3] === 'AGREEMENT#active#') throw new Error('boom');
      return { items: [], hasMore: false };
    });

    const res = await service.getSummary(SCHOOL, CTX);

    expect(res.truncated).toBe(false);
  });
});

describe('DashboardService — FIN-8.14 invoiced keyed on the day of issue', () => {
  let ddb: ReturnType<typeof makeMockDdb>;
  let service: DashboardService;

  const invoice = (over: Record<string, unknown>) => ({
    invoiceId: 'inv',
    status: 'issued',
    grandTotal: 100,
    amountDue: 100,
    amountPaid: 0,
    dueDate: '2099-01-01',
    createdAt: '2026-10-30T00:00:00Z',
    ...over,
  });

  beforeEach(() => {
    ddb = makeMockDdb();
    service = new DashboardService(ddb as never);
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) =>
      args[3] === 'INVOICE'
        ? {
            items: [
              // Drafted 30 Oct, issued (posted) 2 Nov: November's.
              invoice({ invoiceId: 'a', issuedDate: '2026-10-30', postedDate: '2026-11-02' }),
              // Issued before FIN-8.14: no postedDate, keeps its issuedDate.
              invoice({ invoiceId: 'b', issuedDate: '2026-10-15', grandTotal: 40, amountDue: 40 }),
            ],
            hasMore: false,
          }
        : { items: [], hasMore: false },
    );
  });

  it('puts an invoice in the month it was issued, not the month it was drafted', async () => {
    const res = await service.getSummary(SCHOOL, CTX);
    expect(res.monthlyCollections).toEqual([
      { month: '2026-10', collected: 0, invoiced: 40, paymentCount: 0, startDate: '2026-10-01', endDate: '2026-10-31' },
      { month: '2026-11', collected: 0, invoiced: 100, paymentCount: 0, startDate: '2026-11-01', endDate: '2026-11-30' },
    ]);
  });

  it('filters the date range on the day of issue', async () => {
    const nov = await service.getSummary(SCHOOL, CTX, { from: '2026-11-01', to: '2026-11-30' });
    expect(nov.totalInvoiced).toBe(100);

    const oct = await service.getSummary(SCHOOL, CTX, { from: '2026-10-01', to: '2026-10-31' });
    expect(oct.totalInvoiced).toBe(40);
  });
});

describe('DashboardService — #1552 Phase 1 cashToday', () => {
  it('computes cashToday in tenant timezone across completed and partially_refunded payments net of refunds', async () => {
    const ddb = makeMockDdb();
    const identity = { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu') };
    const service = new DashboardService(ddb as never, identity as never);

    const now = new Date();
    const todayIso = now.toISOString();
    const earlierToday = new Date(now.getTime() - 1000).toISOString();
    const lastWeek = new Date(now.getTime() - 7 * 86_400_000).toISOString();

    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) =>
      args[3] === 'PAYMENT'
        ? {
            items: [
              { paymentId: 'p1', status: 'completed', gateway: 'cash', amount: 1500, paidAt: earlierToday, createdAt: earlierToday },
              {
                paymentId: 'p2',
                status: 'partially_refunded',
                gateway: 'esewa',
                amount: 2000,
                refunds: [{ id: 'r1', paymentId: 'p2', amount: 500, reason: 'adj', status: 'completed', refundedAt: todayIso, createdAt: todayIso }],
                paidAt: todayIso,
                createdAt: todayIso,
              },
              { paymentId: 'p3', status: 'completed', gateway: 'cash', amount: 900, paidAt: lastWeek, createdAt: lastWeek },
              { paymentId: 'p4', status: 'refunded', gateway: 'cash', amount: 400, paidAt: todayIso, createdAt: todayIso },
            ],
            hasMore: false,
          }
        : { items: [], hasMore: false },
    );

    const res = await service.getSummary(SCHOOL, CTX, { from: '2020-01-01', to: '2020-01-31' });
    expect(identity.getTenantTimezone).toHaveBeenCalledWith(CTX);
    expect(res.cashToday.paymentCount).toBe(2);
    expect(res.cashToday.total).toBe(3000);
    expect(res.cashToday.byMethod).toEqual({ cash: 1500, esewa: 1500 });
    expect(res.cashToday.lastPaymentAt).toBe(todayIso);
  });
});

describe('DashboardService — #1894 dailyCollections', () => {
  it('lists each day of the current month up to today with money in net of refunds', async () => {
    const ddb = makeMockDdb();
    const identity = { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu') };
    const service = new DashboardService(ddb as never, identity as never);
    const now = new Date().toISOString();
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) =>
      args[3] === 'PAYMENT'
        ? {
            items: [
              { paymentId: 'p1', status: 'completed', gateway: 'cash', amount: 1500, paidAt: now, createdAt: now },
              { paymentId: 'p2', status: 'partially_refunded', gateway: 'esewa', amount: 2000, refunds: [{ id: 'r', amount: 500, status: 'completed' }], paidAt: now, createdAt: now },
              { paymentId: 'p3', status: 'voided', gateway: 'cash', amount: 700, paidAt: now, createdAt: now },
            ],
            hasMore: false,
          }
        : { items: [], hasMore: false },
    );
    const res = await service.getSummary(SCHOOL, CTX, {});
    const today = res.cashToday.date;
    const last = res.dailyCollections[res.dailyCollections.length - 1];
    expect(last.date).toBe(today);
    expect(last).toMatchObject({ collected: 3000, paymentCount: 2, byMethod: { cash: 1500, wallet: 1500 } });
    expect(res.dailyCollections.slice(0, -1).every((d) => d.collected === 0)).toBe(true);
    expect(new Set(res.dailyCollections.map((d) => d.date)).size).toBe(res.dailyCollections.length);
  });
});

describe('DashboardService — monthlyCollections by school month', () => {
  const rows = {
    INVOICE: [
      { invoiceId: 'a', status: 'issued', grandTotal: 100, amountDue: 100, amountPaid: 0, dueDate: '2099-01-01', issuedDate: '2026-11-16', createdAt: '2026-11-16T00:00:00Z' },
      { invoiceId: 'b', status: 'paid', grandTotal: 40, amountDue: 0, amountPaid: 40, dueDate: '2099-01-01', issuedDate: '2026-11-17', createdAt: '2026-11-17T00:00:00Z' },
    ],
    PAYMENT: [
      // 19:00 UTC on 16 Nov is 00:45 on 17 Nov in Kathmandu: Mangsir 1, 2083.
      { paymentId: 'p1', status: 'completed', gateway: 'cash', amount: 25, paidAt: '2026-11-16T19:00:00Z', createdAt: '2026-11-16T19:00:00Z' },
      { paymentId: 'p2', status: 'completed', gateway: 'cash', amount: 15, paidAt: '2026-11-16T10:00:00Z', createdAt: '2026-11-16T10:00:00Z' },
    ],
  } as Record<string, unknown[]>;

  function build(calendar: 'gregorian' | 'bikram_sambat' | Error) {
    const ddb = makeMockDdb();
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => ({ items: rows[args[3] as string] ?? [], hasMore: false }));
    const identity = { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu') };
    const settings = {
      getCalendarSystem: jest.fn(async () => {
        if (calendar instanceof Error) throw calendar;
        return calendar;
      }),
    };
    return new DashboardService(ddb as never, identity as never, settings as never);
  }

  it('buckets payments on the school-local day and invoices on the day of issue, in Bikram Sambat months', async () => {
    const res = await build('bikram_sambat').getSummary(SCHOOL, CTX);
    expect(res.monthlyCollections).toEqual([
      { month: '2083-07', collected: 15, invoiced: 100, paymentCount: 1, startDate: '2026-10-18', endDate: '2026-11-16' },
      { month: '2083-08', collected: 25, invoiced: 40, paymentCount: 1, startDate: '2026-11-17', endDate: '2026-12-15' },
    ]);
  });

  it('#1501: months carry billed, paid on those bills, money in and money in by method, by BS month', async () => {
    const res = await build('bikram_sambat').getSummary(SCHOOL, CTX);
    expect(res.months).toEqual([
      { month: '2083-07', startDate: '2026-10-18', endDate: '2026-11-16', billed: 100, paidOnBills: 0, moneyIn: 15, payments: 1, byMethod: { cash: 15, bank: 0, cheque: 0, wallet: 0 } },
      { month: '2083-08', startDate: '2026-11-17', endDate: '2026-12-15', billed: 40, paidOnBills: 40, moneyIn: 25, payments: 1, byMethod: { cash: 25, bank: 0, cheque: 0, wallet: 0 } },
    ]);
    expect(res.discounts).toBe(0);
  });

  it('#1501: month=2083-08 scopes the figures to that BS month; a bad month is a 400', async () => {
    const svc = build('bikram_sambat');
    const res = await svc.getSummary(SCHOOL, CTX, { month: '2083-08' });
    expect(res.months.map((m) => m.month)).toEqual(['2083-08']);
    expect(res.totalCollected).toBe(25);
    await expect(svc.getSummary(SCHOOL, CTX, { month: '2083-13' })).rejects.toMatchObject({ response: { code: 'INVALID_MONTH' } });
  });

  it('uses gregorian months on the school-local day for a gregorian school, and when settings are unreachable', async () => {
    for (const calendar of ['gregorian', new Error('down')] as const) {
      const res = await build(calendar).getSummary(SCHOOL, CTX);
      expect(res.monthlyCollections).toEqual([
        { month: '2026-11', collected: 40, invoiced: 140, paymentCount: 2, startDate: '2026-11-01', endDate: '2026-11-30' },
      ]);
    }
  });
});

describe('DashboardService — #1501 lastYearSameDate', () => {
  const rows = {
    INVOICE: [
      { invoiceId: 'old', academicYear: '2082-83', status: 'partially_paid', grandTotal: 1000, amountDue: 600, amountPaid: 400, dueDate: '2099-01-01', issuedDate: '2025-05-01', createdAt: '2025-05-01T00:00:00Z' },
    ],
    PAYMENT: [
      { paymentId: 'p1', invoiceId: 'old', status: 'completed', gateway: 'cash', amount: 400, paidAt: '2025-06-01T05:00:00Z', createdAt: '2025-06-01T05:00:00Z' },
    ],
  } as Record<string, unknown[]>;

  function build(getAcademicYears: jest.Mock) {
    const ddb = makeMockDdb();
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => ({ items: rows[args[3] as string] ?? [], hasMore: false }));
    const identity = { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu'), getAcademicYears };
    return new DashboardService(ddb as never, identity as never);
  }

  it('compares this year with last year at the same point, and leaves it out when the years cannot be read', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const years = [
        { yearId: 'y82', name: '2082-83', startDate: '2025-04-14', endDate: '2026-04-13' },
        { yearId: 'y83', name: '2083-84', startDate: '2026-04-14', endDate: '2027-04-13' },
      ];
      const res = await build(jest.fn(async () => years)).getSummary(SCHOOL, CTX);
      expect(res.lastYearSameDate).toEqual({ paidShare: 0.4, asOf: '2025-12-17', academicYear: '2082-83' });

      const down = await build(jest.fn(async () => null)).getSummary(SCHOOL, CTX);
      expect(down).not.toHaveProperty('lastYearSameDate');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the year filter keeps bills written under an earlier label', () => {
  it('counts a bill holding the year id under the year name asked for', async () => {
    const ddb = makeMockDdb();
    const bill = (academicYear: string, grandTotal: number) => ({
      invoiceId: `inv-${academicYear}`, studentId: 'st', status: 'issued', academicYear, grandTotal,
      amountPaid: 0, amountDue: grandTotal, issuedDate: '2026-05-01', createdAt: '2026-05-01T00:00:00Z', dueDate: '2099-01-01', lineItems: [],
    });
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => ({
      items: args[3] === 'INVOICE' ? [bill('ay-1', 100), bill('Year One', 50), bill('Year Zero', 7)] : [],
      hasMore: false,
    }));
    const identity = {
      getAcademicYears: jest.fn(async () => [{ yearId: 'ay-1', name: 'Year One' }, { yearId: 'ay-0', name: 'Year Zero' }]),
      getTenantTimezone: jest.fn(async () => 'UTC'),
    };
    const service = new DashboardService(ddb as never, identity as never);

    const summary = await service.getSummary(SCHOOL, CTX, { academicYear: 'Year One' });

    expect(summary.totalInvoiced).toBe(150);
  });
});

describe('the dashboard asked for a year by its id', () => {
  it('counts the bills of that year', async () => {
    const ddb = makeMockDdb();
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => ({
      items: args[3] === 'INVOICE'
        ? [{ invoiceId: 'i', studentId: 'st', status: 'issued', academicYear: 'Year One', grandTotal: 50, amountPaid: 0, amountDue: 50,
             issuedDate: '2026-05-01', createdAt: '2026-05-01T00:00:00Z', dueDate: '2099-01-01', lineItems: [] }]
        : [],
      hasMore: false,
    }));
    const identity = {
      getAcademicYears: jest.fn(async () => [{ yearId: 'ay-1', name: 'Year One' }]),
      getTenantTimezone: jest.fn(async () => 'UTC'),
    };
    const service = new DashboardService(ddb as never, identity as never);

    expect((await service.getSummary(SCHOOL, CTX, { academicYear: 'ay-1' })).totalInvoiced).toBe(50);
  });
});

describe('what is still out by month', () => {
  it('counts the unpaid bills of a month and how late the oldest is', async () => {
    const ddb = makeMockDdb();
    const bill = (id: string, dueDate: string, amountDue: number) => ({
      invoiceId: id, studentId: 'st', status: 'issued', grandTotal: 100, amountPaid: 100 - amountDue, amountDue,
      issuedDate: '2020-05-01', createdAt: '2020-05-01T00:00:00Z', dueDate, lineItems: [],
    });
    ddb.queryGSI.mockImplementation(async (...args: AnyArgs) => ({
      items: args[3] === 'INVOICE' ? [bill('a', '2020-06-01', 40), bill('b', '2999-01-01', 10), bill('c', '2020-06-01', 0)] : [],
      hasMore: false,
    }));

    const summary = await new DashboardService(ddb as never).getSummary(SCHOOL, CTX);

    expect(summary.stillOutByMonth).toEqual([{ month: '2020-05', bills: 2, daysLate: expect.any(Number) }]);
    expect(summary.stillOutByMonth[0].daysLate).toBeGreaterThan(2000);
  });
});
