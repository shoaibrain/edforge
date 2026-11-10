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
