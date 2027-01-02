import { InvoicesService } from './invoices.service';
import { InvoiceEntity } from '../common/entities/invoice.entity';
import { compareSortKeys, invoiceSortKey, type InvoiceSort } from './invoice-sort';

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const SCHOOL_ID = '22222222-2222-2222-2222-222222222222';
const TODAY = '2026-12-26';

const ctx = { tenantId: TENANT_ID, userId: 'user-1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

const STATUSES = ['issued', 'partially_paid', 'paid', 'overdue', 'draft'];

function entity(i: number): InvoiceEntity {
  const seq = String(i).padStart(6, '0');
  const day = (n: number) => String((n % 28) + 1).padStart(2, '0');
  const month = (n: number) => String((n % 12) + 1).padStart(2, '0');
  const status = STATUSES[i % STATUSES.length];
  return {
    tenantId: TENANT_ID,
    entityKey: `INVOICE#${SCHOOL_ID}#inv-${seq}`,
    invoiceId: `inv-${seq}`,
    invoiceNumber: `INV-2026-${seq}`,
    schoolId: SCHOOL_ID,
    studentId: `student-${i % 900}`,
    status,
    dueDate: `${i % 3 === 0 ? 2027 : 2026}-${month(i * 7)}-${day(i * 11)}`,
    issuedDate: '2026-09-06',
    createdAt: '2026-09-06T00:00:00.000Z',
    totalAmount: 100_000,
    amountDue: status === 'paid' ? 0 : ((i * 7919) % 5000) + 0.25,
    lineItems: [],
    gsi1pk: `TENANT#${TENANT_ID}#SCHOOL#${SCHOOL_ID}`,
    gsi1sk: `INVOICE#${status}#2026-10-01`,
    gsi3pk: `TENANT#${TENANT_ID}#SCHOOL#${SCHOOL_ID}`,
    gsi3sk: `INVNUM#INV-2026-${seq}`,
  } as unknown as InvoiceEntity;
}

/** A table of invoices with DynamoDB's Limit, key order and resume semantics. */
function fakeTable(initial: InvoiceEntity[]) {
  const rows = new Map(initial.map((e) => [e.invoiceId, e]));
  const reads = { queries: 0, batched: 0 };
  const queryGSI = jest.fn(async (
    _client: unknown, indexName: string, _pk: string, _sk: string, _op: string,
    _filter: string | undefined, _values: unknown, _names: unknown,
    limit = 100, forward = true, start?: Record<string, string>,
  ) => {
    reads.queries++;
    const slot = indexName.slice(3);
    const sk = `gsi${slot}sk`;
    const ordered = [...rows.values()].sort((a: any, b: any) =>
      (a[sk] === b[sk] ? a.entityKey.localeCompare(b.entityKey) : a[sk] < b[sk] ? -1 : 1) * (forward ? 1 : -1));
    const from = start
      ? ordered.findIndex((e: any) => (forward
        ? e[sk] > start[sk] || (e[sk] === start[sk] && e.entityKey > start.entityKey)
        : e[sk] < start[sk] || (e[sk] === start[sk] && e.entityKey < start.entityKey)))
      : 0;
    const items = from < 0 ? [] : ordered.slice(from, from + limit);
    const last: any = items[items.length - 1];
    const more = from >= 0 && from + limit < ordered.length;
    return {
      items,
      lastEvaluatedKey: more
        ? Buffer.from(JSON.stringify({ tenantId: last.tenantId, entityKey: last.entityKey, [`gsi${slot}pk`]: last[`gsi${slot}pk`], [sk]: last[sk] })).toString('base64')
        : undefined,
    };
  });
  const batchGetItems = jest.fn(async (_client: unknown, keys: Array<{ entityKey: string }>) => {
    reads.batched += keys.length;
    return keys.map((k) => rows.get(k.entityKey.split('#')[2])).filter(Boolean).reverse();
  });
  return { rows, reads, db: { getClient: jest.fn(async () => ({})), queryGSI, batchGetItems } };
}

function service(table: ReturnType<typeof fakeTable>): InvoicesService {
  const s = Object.create(InvoicesService.prototype) as any;
  Object.assign(s, {
    dynamoDBClient: table.db,
    identityClient: { getSchoolName: jest.fn(async () => 'Alder Ridge School') },
    logger: { log: jest.fn(), warn: jest.fn() },
    totalsCache: new Map(),
    sortCache: new Map(),
    totalsLimits: { pageSize: 500, maxInvoices: 10_000, maxPages: 40, timeBudgetMs: 15_000 },
    sortLimits: { pageSize: 500, maxInvoices: 50_000, maxPages: 200, timeBudgetMs: 60_000 },
    schoolToday: jest.fn(async () => TODAY),
    yearLabels: jest.fn(async () => undefined),
    inCurrentYearNames: jest.fn(async (_s: string, items: unknown[]) => items),
  });
  return s;
}

const expected = (all: InvoiceEntity[], sort: InvoiceSort) =>
  all
    .map((e) => ({ id: e.invoiceId, key: invoiceSortKey({ ...e, id: e.invoiceId } as any, sort, TODAY) }))
    .sort((a, b) => compareSortKeys(a.key, b.key))
    .map((r) => r.id);

async function walk(s: InvoicesService, sort: InvoiceSort, between?: (page: number) => void) {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const r = await s.listSorted(SCHOOL_ID, ctx, {}, sort, { limit: 500, cursor });
    ids.push(...r!.items.map((i) => i.id));
    if (!r!.hasMore) return ids;
    cursor = r!.lastEvaluatedKey;
    between?.(page);
  }
  throw new Error('did not finish');
}

describe('InvoicesService.listSorted', () => {
  const large = Array.from({ length: 24_000 }, (_, i) => entity(i));

  it.each(['late', 'due', 'owed', 'number'] as const)('%s: a large school comes in order, every invoice once', async (sort) => {
    const ids = await walk(service(fakeTable(large)), sort);
    expect(ids).toHaveLength(large.length);
    expect(ids).toEqual(expected(large, sort));
  }, 60_000);

  it('puts the largest amount and the longest overdue on the first page, not only among the first rows read', async () => {
    const all = [...large];
    all[23_999] = { ...all[23_999], status: 'issued', amountDue: 99_999, dueDate: '2020-01-01' } as InvoiceEntity;
    for (const sort of ['owed', 'late'] as const) {
      const r = await service(fakeTable(all)).listSorted(SCHOOL_ID, ctx, {}, sort, { limit: 50 });
      expect(r!.items[0].id).toBe('inv-023999');
      expect(r!.sort).toBe(sort);
    }
  }, 30_000);

  it('number order reads only the page from the number index', async () => {
    const table = fakeTable(large);
    const r = await service(table).listSorted(SCHOOL_ID, ctx, {}, 'number', { limit: 50 });
    expect(r!.items).toHaveLength(50);
    expect(table.reads).toEqual({ queries: 1, batched: 0 });
  });

  it('a later page reuses the first read and fetches only its own rows', async () => {
    const table = fakeTable(large);
    const s = service(table);
    const first = await s.listSorted(SCHOOL_ID, ctx, {}, 'owed', { limit: 50 });
    const queries = table.reads.queries;
    await s.listSorted(SCHOOL_ID, ctx, {}, 'owed', { limit: 50, cursor: first!.lastEvaluatedKey });
    expect(table.reads.queries).toBe(queries);
    expect(table.reads.batched).toBe(100);
  }, 30_000);

  it.each([['reusing the order', false], ['reading again', true]])(
    'skips and repeats nothing when invoices are added and removed between pages, %s',
    async (_name, evicted) => {
      const start = large.slice(0, 2_000);
      const table = fakeTable(start);
      const s = service(table);
      const order = expected(start, 'due');
      const removed = order[10];
      let added = 100_000;
      const ids = await walk(s, 'due', (page) => {
        if (page === 0) table.rows.delete(removed);
        const e = { ...entity(added), dueDate: '2000-01-01' } as InvoiceEntity;
        added++;
        table.rows.set(e.invoiceId, e);
        if (evicted) (s as any).sortCache.clear();
      });
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual(order);
    },
  );

  it('a new first page reads afresh', async () => {
    const table = fakeTable(large.slice(0, 100));
    const s = service(table);
    await s.listSorted(SCHOOL_ID, ctx, {}, 'owed', { limit: 10 });
    const e = { ...entity(200_000), status: 'issued', amountDue: 99_999 } as InvoiceEntity;
    table.rows.set(e.invoiceId, e);
    const again = await s.listSorted(SCHOOL_ID, ctx, {}, 'owed', { limit: 10 });
    expect(again!.items[0].id).toBe(e.invoiceId);
  });

  it('keeps each filter its own order between pages', async () => {
    const all = large.slice(0, 200);
    const s = service(fakeTable(all));
    jest.spyOn(s as any, 'readStaffList').mockImplementation(async (...args: any[]) => ({
      items: all.filter((e) => args[2].studentIds.includes(e.studentId)).map((e) => ({ ...e, id: e.invoiceId })),
      truncated: false,
    }));
    const one = { studentIds: ['student-1', 'student-2', 'student-3'] };
    const other = { studentIds: ['student-4', 'student-5', 'student-6'] };
    const first = await s.listSorted(SCHOOL_ID, ctx, one, 'number', { limit: 2 });
    await s.listSorted(SCHOOL_ID, ctx, other, 'number', { limit: 2 });
    const next = await s.listSorted(SCHOOL_ID, ctx, one, 'number', { limit: 2, cursor: first!.lastEvaluatedKey });
    expect(next!.items.map((i) => i.id)).toEqual(['inv-000003']);
  });

  it.each([
    ['issued', 5, '2026-12-25', true],
    ['partially_paid', 5, '2026-12-25', true],
    ['overdue', 5, '2026-12-25', true],
    ['draft', 5, '2026-12-25', false],
    ['paid', 5, '2026-12-25', false],
    ['void', 5, '2026-12-25', false],
    ['issued', 0, '2026-12-25', false],
    ['issued', 5, TODAY, false],
  ])('late order: %s owing %d due %s leads is %s', (status, amountDue, dueDate, leads) => {
    const key = invoiceSortKey({ id: 'a', invoiceNumber: '1', status, amountDue, dueDate } as any, 'late', TODAY);
    expect(key[0]).toBe(leads ? 0 : 1);
  });

  it('offers no order when the list is too large to read in full', async () => {
    const s = service(fakeTable(large));
    s.sortLimits = { ...s.sortLimits, maxInvoices: 1_000 };
    await expect(s.listSorted(SCHOOL_ID, ctx, {}, 'owed', { limit: 50 })).resolves.toBeUndefined();
  });

  it('refuses a cursor of another sort', async () => {
    const s = service(fakeTable(large.slice(0, 200)));
    const first = await s.listSorted(SCHOOL_ID, ctx, {}, 'owed', { limit: 10 });
    await expect(s.listSorted(SCHOOL_ID, ctx, {}, 'due', { limit: 10, cursor: first!.lastEvaluatedKey }))
      .rejects.toMatchObject({ status: 400 });
  });
});
