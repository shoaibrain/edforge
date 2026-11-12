/**
 * `StudentAccountsService.getLedger` — date ordering.
 *
 * The ledger was read off the main table with `begins_with(LEDGER#{accountId})`.
 * The full sort key is `LEDGER#{accountId}#{entryId}` and `entryId` is a random
 * uuid v4, so DynamoDB returned the entries ordered by that uuid — arbitrarily.
 *
 * That is worse than cosmetic. Every entry carries a running `balance`, which
 * is only meaningful read oldest → newest, so the column contradicted itself;
 * and because `limit`/`cursor` page in sort-key order, "the first 50 entries"
 * was an arbitrary subset rather than the oldest 50.
 *
 * GSI2 (`LEDGER#{date}#{entryId}`, student scope) is the ordering the data
 * model already intended. These cases pin the read to it.
 */

import { StudentAccountsService } from './student-accounts.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import type { LedgerEntryEntity } from '../common/entities/ledger-entry.entity';

const ctx = {
  tenantId: 'tenant-x',
  userId: 'user-1',
  role: 'TenantAdmin',
  jwtToken: 'jwt-x',
} as any;

const ACCOUNT_ID = 'acc-1';
const STUDENT_ID = 'stu-1';

function entry(overrides: Partial<LedgerEntryEntity> = {}): LedgerEntryEntity {
  return {
    tenantId: 'tenant-x',
    entityKey: 'LEDGER#acc-1#e1',
    entityType: 'LEDGER_ENTRY',
    entryId: 'e1',
    studentAccountId: ACCOUNT_ID,
    studentId: STUDENT_ID,
    entryType: 'opening_balance',
    referenceId: 'ref-1',
    description: 'Opening balance',
    debit: 22550,
    credit: 0,
    balance: 22550,
    date: '2026-11-03',
    gsi2pk: 'x',
    gsi2sk: 'x',
    createdAt: '2026-11-03T00:00:00Z',
    createdBy: 'u',
    updatedAt: '2026-11-03T00:00:00Z',
    updatedBy: 'u',
    version: 1,
    ...overrides,
  } as LedgerEntryEntity;
}

describe('StudentAccountsService.getLedger — date ordering', () => {
  let service: StudentAccountsService;
  let ddb: any;

  beforeEach(() => {
    ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    service = new StudentAccountsService(
      ddb,
      { getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map()) } as any,
      { emit: jest.fn() } as any,
    );
  });

  it('reads GSI2 on student scope, oldest entry first', async () => {
    await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx);

    expect(ddb.queryGSI).toHaveBeenCalledTimes(1);
    const [, indexName, pkValue, skValue, skOperator] = ddb.queryGSI.mock.calls[0];
    expect(indexName).toBe('GSI2');
    expect(pkValue).toBe(GSIKeyBuilder.studentScope(ctx.tenantId, STUDENT_ID));
    expect(skValue).toBe('LEDGER#');
    expect(skOperator).toBe('begins_with');

    // scanIndexForward — the running `balance` column only reads correctly
    // oldest → newest.
    expect(ddb.queryGSI.mock.calls[0][9]).toBe(true);
  });

  it('never falls back to the uuid-ordered main-table query', async () => {
    await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx);

    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('narrows the student-scoped partition to this account', async () => {
    await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx);

    const [, , , , , filterExpression, filterValues] = ddb.queryGSI.mock.calls[0];
    expect(filterExpression).toBe('studentAccountId = :accountId');
    expect(filterValues).toEqual({ ':accountId': ACCOUNT_ID });
  });

  it('drops a pre-deploy cursor rather than 500ing mid-pagination', async () => {
    // A main-table LastEvaluatedKey is {tenantId, entityKey}; an index one
    // also carries {gsi2pk, gsi2sk}. During a rolling deploy a client can
    // still hold the old shape, and DynamoDB rejects a start key that does
    // not match the index key schema.
    const staleCursor = Buffer.from(
      JSON.stringify({ tenantId: 'tenant-x', entityKey: 'LEDGER#acc-1#e1' }),
    ).toString('base64');

    await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { cursor: staleCursor });

    expect(ddb.queryGSI.mock.calls[0][10]).toBeUndefined();
  });

  it('keeps a cursor that already matches the index key schema', async () => {
    const indexCursor = Buffer.from(
      JSON.stringify({
        tenantId: 'tenant-x',
        entityKey: 'LEDGER#acc-1#e1',
        gsi2pk: 'TENANT#tenant-x#STUDENT#stu-1',
        gsi2sk: 'LEDGER#2026-11-03#e1',
      }),
    ).toString('base64');

    await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { cursor: indexCursor });

    expect(ddb.queryGSI.mock.calls[0][10]).toMatchObject({
      gsi2pk: 'TENANT#tenant-x#STUDENT#stu-1',
    });
  });

  it('maps entries and forwards pagination unchanged', async () => {
    ddb.queryGSI.mockResolvedValue({
      items: [entry(), entry({ entryId: 'e2', date: '2026-11-04', balance: 26650 })],
      lastEvaluatedKey: 'cursor-2',
      hasMore: true,
    });

    const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 2 });

    expect(res.items.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(res.items[0].balance).toBe(22550);
    expect(res.lastEvaluatedKey).toBe('cursor-2');
    expect(res.hasMore).toBe(true);
    expect(ddb.queryGSI.mock.calls[0][8]).toBe(2);
  });
});

describe('StudentAccountsService.getLedger — order within a day', () => {
  const PARTITION = GSIKeyBuilder.studentScope(ctx.tenantId, STUDENT_ID);
  let service: StudentAccountsService;
  let ddb: any;

  function written(
    entryId: string,
    date: string,
    createdAt: string,
    amounts: { debit?: number; credit?: number; balance: number },
    seq?: number,
  ): LedgerEntryEntity {
    return entry({
      entryId,
      entityKey: `LEDGER#${ACCOUNT_ID}#${entryId}`,
      gsi2pk: PARTITION,
      gsi2sk: `LEDGER#${date}#${entryId}`,
      date,
      createdAt: `${date}T${createdAt}Z`,
      debit: amounts.debit ?? 0,
      credit: amounts.credit ?? 0,
      balance: amounts.balance,
      ...(seq !== undefined ? { seq } : {}),
    });
  }

  /** The index orders a day by uuid; a read returns rows in that order. */
  function inIndexOrder(entries: LedgerEntryEntity[]): LedgerEntryEntity[] {
    return [...entries].sort((a, b) => (a.gsi2sk < b.gsi2sk ? -1 : 1));
  }

  function keyOf(e: LedgerEntryEntity): Record<string, string> {
    return { tenantId: e.tenantId, entityKey: e.entityKey, gsi2pk: e.gsi2pk, gsi2sk: e.gsi2sk };
  }

  function cursorAt(e: LedgerEntryEntity): string {
    return Buffer.from(JSON.stringify(keyOf(e))).toString('base64');
  }

  function decoded(cursor: string | undefined): unknown {
    return cursor ? JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) : undefined;
  }

  beforeEach(() => {
    ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    service = new StudentAccountsService(ddb, {} as any, { emit: jest.fn() } as any);
  });

  it('puts a day whose uuid order differs from write order back in write order', async () => {
    const invoice = written('f9', '2026-11-04', '09:00:00.000', { debit: 1000, balance: 1000 });
    const firstPayment = written('0a', '2026-11-04', '10:00:00.000', { credit: 600, balance: 400 });
    const secondPayment = written('7c', '2026-11-04', '11:00:00.000', { credit: 400, balance: 0 });
    ddb.queryGSI.mockResolvedValueOnce({
      items: inIndexOrder([invoice, firstPayment, secondPayment]),
      hasMore: false,
    });

    const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx);

    expect(res.items.map((e) => e.id)).toEqual(['f9', '0a', '7c']);
    expect(res.items.map((e) => e.balance)).toEqual([1000, 400, 0]);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(1);
  });

  it('orders one transaction by seq when its entries share a timestamp', async () => {
    const charge = written('e5', '2026-11-04', '09:00:00.000', { debit: 500, balance: 500 }, 0);
    const discount = written('1b', '2026-11-04', '09:00:00.000', { credit: 50, balance: 450 }, 1);
    ddb.queryGSI.mockResolvedValueOnce({ items: inIndexOrder([charge, discount]), hasMore: false });

    const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx);

    expect(res.items.map((e) => e.id)).toEqual(['e5', '1b']);
  });

  it('chains older entries with no seq by balance, even when they open the page', async () => {
    const tuition = written('d2', '2026-11-04', '09:00:00.000', { debit: 300, balance: 1300 });
    const transport = written('3e', '2026-11-04', '09:00:00.000', { debit: 200, balance: 1500 });
    ddb.queryGSI.mockResolvedValueOnce({ items: inIndexOrder([tuition, transport]), hasMore: false });

    const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx);

    expect(res.items.map((e) => e.balance)).toEqual([1300, 1500]);
  });

  describe('a page that stops inside a day', () => {
    const opening = written('aa', '2026-11-03', '08:00:00.000', { debit: 1000, balance: 1000 });
    const invoice = written('b0', '2026-11-04', '09:00:00.000', { debit: 500, balance: 1500 });
    const payment = written('e1', '2026-11-04', '10:00:00.000', { credit: 1500, balance: 0 });
    const nextDay = written('01', '2026-11-05', '09:00:00.000', { debit: 700, balance: 700 });

    it('reads on to the end of the day and returns it in write order', async () => {
      // Page one ends on `b0`; `e1` sorts after it in the index but on the
      // same day, so without reading on it would open page two.
      ddb.queryGSI
        .mockResolvedValueOnce({
          items: [opening, invoice],
          lastEvaluatedKey: cursorAt(invoice),
          hasMore: true,
        })
        .mockResolvedValueOnce({
          items: [payment, nextDay],
          lastEvaluatedKey: cursorAt(nextDay),
          hasMore: true,
        });

      const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 2 });

      expect(res.items.map((e) => e.id)).toEqual(['aa', 'b0', 'e1']);
      expect(res.hasMore).toBe(true);
      expect(decoded(res.lastEvaluatedKey)).toEqual(keyOf(payment));
      expect(ddb.queryGSI.mock.calls[1][10]).toEqual(keyOf(invoice));
    });

    it('sorts a day whose later-written entry the index put on page one', async () => {
      // Index order: b0 < e1, but here e1 was written first.
      const earlyPayment = written('e1', '2026-11-04', '07:00:00.000', { credit: 1000, balance: 0 });
      const lateInvoice = written('b0', '2026-11-04', '09:00:00.000', { debit: 500, balance: 500 });
      ddb.queryGSI
        .mockResolvedValueOnce({
          items: [opening, lateInvoice],
          lastEvaluatedKey: cursorAt(lateInvoice),
          hasMore: true,
        })
        .mockResolvedValueOnce({ items: [earlyPayment], hasMore: false });

      const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 2 });

      expect(res.items.map((e) => e.id)).toEqual(['aa', 'e1', 'b0']);
      expect(res.items.map((e) => e.balance)).toEqual([1000, 0, 500]);
      expect(res.hasMore).toBe(false);
      expect(res.lastEvaluatedKey).toBeUndefined();
    });

    it('resumes the next page on the following day', async () => {
      ddb.queryGSI
        .mockResolvedValueOnce({
          items: [opening, invoice],
          lastEvaluatedKey: cursorAt(invoice),
          hasMore: true,
        })
        .mockResolvedValueOnce({
          items: [payment, nextDay],
          lastEvaluatedKey: cursorAt(nextDay),
          hasMore: true,
        });
      const first = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 2 });

      ddb.queryGSI.mockReset();
      ddb.queryGSI.mockResolvedValueOnce({ items: [nextDay], hasMore: false });
      const second = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, {
        limit: 2,
        cursor: first.lastEvaluatedKey,
      });

      expect(ddb.queryGSI.mock.calls[0][10]).toEqual(keyOf(payment));
      expect(second.items.map((e) => e.id)).toEqual(['01']);
      expect([...first.items, ...second.items].map((e) => e.id)).toEqual(['aa', 'b0', 'e1', '01']);
    });

    it('points the cursor at the page end when the day already ended there', async () => {
      ddb.queryGSI
        .mockResolvedValueOnce({
          items: [opening, invoice],
          lastEvaluatedKey: cursorAt(invoice),
          hasMore: true,
        })
        .mockResolvedValueOnce({
          items: [nextDay],
          lastEvaluatedKey: cursorAt(nextDay),
          hasMore: true,
        });

      const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 2 });

      expect(res.items.map((e) => e.id)).toEqual(['aa', 'b0']);
      expect(decoded(res.lastEvaluatedKey)).toEqual(keyOf(invoice));
      expect(res.hasMore).toBe(true);
    });

    it('keeps reading while a read returns only the same day', async () => {
      const refund = written('f0', '2026-11-04', '11:00:00.000', { debit: 100, balance: 100 });
      ddb.queryGSI
        .mockResolvedValueOnce({
          items: [opening, invoice],
          lastEvaluatedKey: cursorAt(invoice),
          hasMore: true,
        })
        .mockResolvedValueOnce({
          items: [payment],
          lastEvaluatedKey: cursorAt(payment),
          hasMore: true,
        })
        .mockResolvedValueOnce({ items: [refund], hasMore: false });

      const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 2 });

      expect(res.items.map((e) => e.id)).toEqual(['aa', 'b0', 'e1', 'f0']);
      expect(ddb.queryGSI.mock.calls[2][10]).toEqual(keyOf(payment));
      expect(res.hasMore).toBe(false);
    });

    it('takes the day from the cursor when the filter emptied page one', async () => {
      ddb.queryGSI
        .mockResolvedValueOnce({ items: [], lastEvaluatedKey: cursorAt(invoice), hasMore: true })
        .mockResolvedValueOnce({
          items: [payment, nextDay],
          lastEvaluatedKey: cursorAt(nextDay),
          hasMore: true,
        });

      const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 2 });

      expect(res.items.map((e) => e.id)).toEqual(['e1']);
      expect(decoded(res.lastEvaluatedKey)).toEqual(keyOf(payment));
    });

    it('splits a day that runs past the read cap rather than reading without end', async () => {
      ddb.queryGSI.mockResolvedValue({
        items: [invoice],
        lastEvaluatedKey: cursorAt(invoice),
        hasMore: true,
      });

      const res = await service.getLedger(ACCOUNT_ID, STUDENT_ID, ctx, { limit: 1 });

      expect(ddb.queryGSI).toHaveBeenCalledTimes(11);
      expect(res.hasMore).toBe(true);
      expect(decoded(res.lastEvaluatedKey)).toEqual(keyOf(invoice));
    });
  });
});
