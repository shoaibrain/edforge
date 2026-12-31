/**
 * GET …/invoices/totals (B-4): the totals of exactly what the staff list
 * returns, read through the list's own paths, plus the list's new status
 * list and date bounds.
 */

import { InvoicesService, invoiceTotalsCacheKey } from './invoices.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const SCHOOL_PK = `TENANT#${TENANT}#SCHOOL#${SCHOOL}`;
const ctx = { tenantId: TENANT, userId: 'user-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function entity(i: number, overrides: Partial<InvoiceEntity> = {}): InvoiceEntity {
  const seq = String(i).padStart(4, '0');
  const studentId = overrides.studentId ?? `stu-${i % 3}`;
  return {
    tenantId: TENANT,
    entityKey: `INVOICE#${SCHOOL}#inv-${seq}`,
    entityType: 'INVOICE',
    invoiceId: `inv-${seq}`,
    invoiceNumber: `INV-420-2604-${seq}`,
    studentAccountId: `acct-${studentId}`,
    studentId,
    studentName: 'Test Student',
    schoolId: SCHOOL,
    schoolName: 'Test School',
    academicYear: '2083',
    billingPeriod: 'Baishakh 2083',
    lineItems: [],
    subtotal: 1000,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 1000,
    amountPaid: 250,
    amountDue: 750,
    currency: 'NPR',
    dueDate: '2026-04-20',
    issuedDate: '2026-04-14',
    status: 'partially_paid',
    gradeLevel: '4',
    gsi1pk: SCHOOL_PK,
    gsi1sk: `INVOICE#issued#2026-04-${seq}`,
    gsi2pk: `TENANT#${TENANT}#STUDENT#${studentId}`,
    gsi2sk: `INVOICE#2026-04-${seq}`,
    gsi14pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}#GRADE#4`,
    gsi14sk: `INVOICE#2026-04-${seq}`,
    createdAt: `2026-04-14T00:00:00.${seq.slice(-3)}Z`,
    updatedAt: '2026-04-14T00:00:00Z',
    ...overrides,
  } as unknown as InvoiceEntity;
}

/** DynamoDB paging over one partition: `limit` rows per read, a key after the last row read. */
function fakeQueryGSI(rows: InvoiceEntity[]) {
  return jest.fn(async (
    _client: unknown, indexName: string, pkValue: string, _sk: string, _op: string,
    _filter: unknown, _values: unknown, _names: unknown,
    limit: number, _forward: boolean, startKey: Record<string, any> | undefined,
  ) => {
    const slot = indexName.toLowerCase().replace(/^gsi/, '');
    const partition = rows.filter((r) => (r as any)[`gsi${slot}pk`] === pkValue);
    const start = startKey ? partition.findIndex((r) => r.entityKey === startKey.entityKey) + 1 : 0;
    const read = partition.slice(start, start + limit);
    const last = read[read.length - 1] as any;
    const more = start + read.length < partition.length;
    const lek = more && last
      ? { tenantId: last.tenantId, entityKey: last.entityKey, [`gsi${slot}pk`]: last[`gsi${slot}pk`], [`gsi${slot}sk`]: last[`gsi${slot}sk`] }
      : undefined;
    return { items: read, lastEvaluatedKey: lek ? Buffer.from(JSON.stringify(lek)).toString('base64') : undefined, hasMore: more };
  });
}

function build(rows: InvoiceEntity[], calendarSystem = 'gregorian') {
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    writeStamp: jest.fn().mockResolvedValue({ revision: 1, busyUntil: 0 }),
    queryGSI: fakeQueryGSI(rows),
  };
  const identityClient = {
    getSchoolName: jest.fn().mockResolvedValue('Test School'),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
  };
  const tenantSettings = { getCalendarSystem: jest.fn().mockResolvedValue(calendarSystem) };
  const service = new InvoicesService(
    dynamoDBClient as any, {} as any, identityClient as any, tenantSettings as any,
    {} as any, {} as any, {} as any, {} as any,
  );
  return { service, dynamoDBClient, tenantSettings };
}

async function listAll(service: InvoicesService, filters: Parameters<InvoicesService['list']>[2]) {
  const items = [];
  let cursor: string | undefined;
  do {
    const page = await service.list(SCHOOL, ctx, { ...filters, limit: 7, cursor });
    items.push(...page.items);
    cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
  } while (cursor);
  return items;
}

const filterCalls = (mock: jest.Mock) => mock.mock.calls.map((c) => [c[1], c[2], c[5], c[6], c[7]]);

describe('InvoicesService.totals', () => {
  const rows = Array.from({ length: 23 }, (_, i) => entity(i));

  it('totals the rows the list returns for the same filters, read the same way', async () => {
    const filters = {
      status: ['issued', 'partially_paid', 'overdue'],
      academicYear: '2083',
      dueFrom: '2026-04-01',
      dueTo: '2026-04-30',
    };
    const forList = build(rows);
    const listed = await listAll(forList.service, filters);
    const forTotals = build(rows);
    forTotals.service.totalsLimits = { ...forTotals.service.totalsLimits, pageSize: 7 };

    const totals = await forTotals.service.totals(SCHOOL, ctx, filters);

    expect(totals.count).toBe(listed.length);
    expect(totals.count).toBe(23);
    expect(totals.billed).toBe(listed.reduce((n, inv) => n + inv.grandTotal, 0));
    expect(totals.owed).toBe(17250);
    expect(totals.truncated).toBe(false);
    expect(filterCalls(forTotals.dynamoDBClient.queryGSI)).toEqual(filterCalls(forList.dynamoDBClient.queryGSI));
  });

  it('a grade with no student or search reads the grade index, as the list does', async () => {
    const { service, dynamoDBClient } = build(rows);

    const totals = await service.totals(SCHOOL, ctx, { gradeLevel: '4' });

    expect(dynamoDBClient.queryGSI.mock.calls[0][1]).toBe('GSI14');
    expect(totals.count).toBe(23);
  });

  it('a status list matches any of them, overdue keeping its past-due partials', async () => {
    const { service, dynamoDBClient } = build([]);

    await service.list(SCHOOL, ctx, { status: ['issued', 'overdue'] });

    const [, , , , , expression, values, names] = dynamoDBClient.queryGSI.mock.calls[0];
    expect(expression).toBe('(#status IN (:status0, :status1) OR (#status = :partiallyPaid AND dueDate < :today))');
    expect(values).toMatchObject({ ':status0': 'issued', ':status1': 'overdue', ':partiallyPaid': 'partially_paid' });
    expect(names).toEqual({ '#status': 'status' });
  });

  it('a list without overdue is a plain IN; a one-value list stays the equality filter', async () => {
    const { service, dynamoDBClient } = build([]);

    await service.list(SCHOOL, ctx, { status: ['draft', 'paid'] });
    await service.list(SCHOOL, ctx, { status: ['paid'] });

    expect(dynamoDBClient.queryGSI.mock.calls[0][5]).toBe('(#status IN (:status0, :status1))');
    expect(dynamoDBClient.queryGSI.mock.calls.at(-1)![5]).toBe('#status = :status');
  });

  it('date bounds are inclusive filters on every list path', async () => {
    const { service, dynamoDBClient } = build([]);
    const range = { dueFrom: '2026-04-01', dueTo: '2026-04-30', issuedFrom: '2026-03-01', issuedTo: '2026-03-31' };
    const clauses = 'dueDate >= :dueFrom AND dueDate < :dueBefore AND issuedDate >= :issuedFrom AND issuedDate < :issuedBefore';

    await service.list(SCHOOL, ctx, range);
    await service.list(SCHOOL, ctx, { ...range, studentId: 'stu-1' });
    await service.listBySchoolAndGrade(SCHOOL, '4', ctx, range);
    await service.listForStudents(SCHOOL, ['stu-1'], ctx, range);

    for (const call of dynamoDBClient.queryGSI.mock.calls) {
      expect(call[5]).toContain(clauses);
      expect(call[6]).toMatchObject({
        ':dueFrom': '2026-04-01', ':dueBefore': '2026-05-01', ':issuedFrom': '2026-03-01', ':issuedBefore': '2026-04-01',
      });
    }
    expect(dynamoDBClient.queryGSI.mock.calls.map((c) => c[1])).toEqual(['GSI1', 'GSI2', 'GSI14', 'GSI2']);
  });

  it('stops at its budget and says the figures are partial', async () => {
    const { service } = build(rows);
    service.totalsLimits = { pageSize: 5, maxInvoices: 10, maxPages: 40, timeBudgetMs: 60_000 };

    const totals = await service.totals(SCHOOL, ctx, {});

    expect(totals.truncated).toBe(true);
    expect(totals.count).toBe(10);
  });

  it('carries the school today, the calendar and monthBy', async () => {
    const { service } = build([entity(1, { dueDate: '2026-04-13' }), entity(2, { dueDate: '2026-04-14' })], 'bikram_sambat');

    const totals = await service.totals(SCHOOL, ctx, {});

    expect(totals).toMatchObject({ schoolId: SCHOOL, calendarSystem: 'bikram_sambat', monthBy: 'due' });
    expect(totals.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(totals.byMonth.map((m) => m.month)).toEqual(['2082-12', '2083-01']);
    expect(totals.byStatus).toHaveLength(7);
  });

  it('reuses the totals of the same filters for a minute', async () => {
    const { service, dynamoDBClient } = build(rows);

    await service.totals(SCHOOL, ctx, { status: ['issued', 'overdue'], academicYear: '2083' });
    const reads = dynamoDBClient.queryGSI.mock.calls.length;
    await service.totals(SCHOOL, ctx, { academicYear: '2083', status: ['overdue', 'issued'] });
    expect(dynamoDBClient.queryGSI.mock.calls.length).toBe(reads);

    await service.totals(SCHOOL, ctx, { status: ['issued', 'overdue'], academicYear: '2083' }, 'issued');
    expect(dynamoDBClient.queryGSI.mock.calls.length).toBeGreaterThan(reads);
  });

  it('reads again once anything has been written, so an issued draft leaves its count', async () => {
    const { service, dynamoDBClient } = build(rows);
    await service.totals(SCHOOL, ctx, {});
    const reads = dynamoDBClient.queryGSI.mock.calls.length;

    dynamoDBClient.writeStamp.mockResolvedValue({ revision: 2, busyUntil: 0 });
    await service.totals(SCHOOL, ctx, {});
    expect(dynamoDBClient.queryGSI.mock.calls.length).toBeGreaterThan(reads);
  });

  it('holds nothing while writes may still be landing', async () => {
    const { service, dynamoDBClient } = build(rows);
    dynamoDBClient.writeStamp.mockResolvedValue({ revision: 1, busyUntil: Date.now() + 20_000 });
    await service.totals(SCHOOL, ctx, {});
    const reads = dynamoDBClient.queryGSI.mock.calls.length;
    await service.totals(SCHOOL, ctx, {});
    expect(dynamoDBClient.queryGSI.mock.calls.length).toBeGreaterThan(reads);
  });
});

describe('invoiceTotalsCacheKey', () => {
  it('is the tenant, the school and the set filters in a fixed order', () => {
    const a = invoiceTotalsCacheKey(TENANT, SCHOOL, { status: ['overdue', 'issued'], gradeLevel: '4', search: undefined }, 'due');
    const b = invoiceTotalsCacheKey(TENANT, SCHOOL, { gradeLevel: '4', status: ['issued', 'overdue'], studentId: '' }, 'due');
    expect(a).toBe(b);
    expect(a.startsWith(`${TENANT}:${SCHOOL}:`)).toBe(true);
    expect(invoiceTotalsCacheKey(TENANT, 'other-school', { gradeLevel: '4', status: ['issued', 'overdue'] }, 'due')).not.toBe(a);
    expect(invoiceTotalsCacheKey(TENANT, SCHOOL, { gradeLevel: '5', status: ['issued', 'overdue'] }, 'due')).not.toBe(a);
    expect(invoiceTotalsCacheKey(TENANT, SCHOOL, { gradeLevel: '4', status: ['issued', 'overdue'] }, 'issued')).not.toBe(a);
  });
});

describe('totals and export of a renamed year', () => {
  const setup = () => {
    const h = build([entity(0, { academicYear: 'Old name' })]);
    const identity = (h.service as any).identityClient;
    identity.getAcademicYears = jest.fn().mockResolvedValue([{ yearId: 'ay-1', name: 'Year now' }]);
    (h.service as any).feeStructuresService.yearLabels = jest.fn().mockResolvedValue(['Old name']);
    (h.service as any).feeStructuresService.getByIds = jest.fn().mockResolvedValue([]);
    return h;
  };

  it('reads every label of the year, and names the rows as the year is named now', async () => {
    const { service, dynamoDBClient } = setup();
    const named = jest.spyOn(service, 'inCurrentYearNames');

    await service.totals(SCHOOL, ctx, { academicYear: 'Year now' });

    expect(dynamoDBClient.queryGSI.mock.calls[0][6]).toEqual(expect.objectContaining({ ':academicYear2': 'Old name' }));
    expect(named).toHaveBeenCalled();
  });
});
