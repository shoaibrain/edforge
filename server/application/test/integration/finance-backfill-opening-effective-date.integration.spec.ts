/**
 * FIN-6.5 — the previous-balance effectiveDate backfill against a real local
 * DynamoDB: the conditional update keeps a re-run, or an entry dated mid-run,
 * from being overwritten, and OPENING_EFFECTIVE_DATE_MISSING reads 0 after.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  applyOne,
  planBackfill,
  readRows,
  type OpeningRow,
} from '../../../../scripts/operations/finance-backfill-opening-effective-date';
import { openingEffectiveDateMissing } from '../../../../scripts/operations/finance-balance-reconciliation';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-opening-date-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111265';
const OTHER_TENANT = 'aaaaaaaa-1111-4111-8111-111111112265';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222265';
const ACC = 'acct-265';

describe('previous-balance effectiveDate backfill (real local DynamoDB)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;

  const account = (tenantId: string, asOf?: string) => ({
    tenantId,
    entityKey: `BILLING_ACCOUNT#${SCHOOL}#stu-265`,
    entityType: 'BILLING_ACCOUNT',
    accountId: ACC,
    schoolId: SCHOOL,
    studentId: 'stu-265',
    balance: 4500,
    openingBalance: 4500,
    ...(asOf ? { openingBalanceAsOf: asOf } : {}),
  });
  const entry = (tenantId: string, entryId: string, extra: Record<string, unknown>) => ({
    tenantId,
    entityKey: `LEDGER#${ACC}#${entryId}`,
    entityType: 'LEDGER_ENTRY',
    entryId,
    studentAccountId: ACC,
    referenceId: `OPENING#${ACC}`,
    date: '2026-11-01',
    credit: 0,
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  });
  const read = async (tenantId: string, entryId: string) =>
    (await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId, entityKey: `LEDGER#${ACC}#${entryId}` } }))).Item!;
  const all = async (tenantId: string) => {
    const rows: OpeningRow[] = [];
    for await (const r of readRows(doc, { table: TABLE, tenant: tenantId })) rows.push(r);
    return rows;
  };
  const missing = async (tenantId: string) => {
    const rows = (await all(tenantId)) as any[];
    return openingEffectiveDateMissing(
      rows.filter((r) => r.entityType === 'BILLING_ACCOUNT'),
      rows.filter((r) => r.entityType === 'LEDGER_ENTRY'),
    );
  };

  beforeAll(async () => {
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    await raw.send(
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
        ],
      }),
    );
    doc = DynamoDBDocumentClient.from(raw);
    const rows = [
      account(TENANT, '2026-04-12'),
      entry(TENANT, 'set', { entryType: 'opening_balance', debit: 5000 }),
      entry(TENANT, 'rev', { entryType: 'adjustment', debit: -500 }),
      entry(TENANT, 'dated', { entryType: 'adjustment', debit: 0, effectiveDate: '2026-04-10' }),
      entry(TENANT, 'inv', { entryType: 'invoice', referenceId: 'inv-1', debit: 1000 }),
      account(OTHER_TENANT, '2026-05-01'),
      entry(OTHER_TENANT, 'set', { entryType: 'opening_balance', debit: 2000 }),
    ];
    for (const Item of rows) await doc.send(new PutCommand({ TableName: TABLE, Item }));
  });

  afterAll(async () => {
    try {
      await raw?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    raw?.destroy();
  });

  it("a dry run plans the tenant's undated previous-balance entries only and writes nothing", async () => {
    const plan = planBackfill(await all(TENANT));
    expect(plan.map((p) => [p.entryId, p.effectiveDate]).sort()).toEqual([
      ['rev', '2026-04-12'],
      ['set', '2026-04-12'],
    ]);
    expect((await read(TENANT, 'set')).effectiveDate).toBeUndefined();
    expect(await missing(TENANT)).toHaveLength(2);
  });

  it('an entry dated after it was read is skipped, not overwritten', async () => {
    const [stale] = planBackfill(await all(TENANT)).filter((p) => p.entryId === 'rev');
    await doc.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { tenantId: TENANT, entityKey: stale.entityKey },
        UpdateExpression: 'SET effectiveDate = :d',
        ExpressionAttributeValues: { ':d': '2026-04-11' },
      }),
    );
    await expect(applyOne(doc, TABLE, stale)).resolves.toBe('skipped_changed');
    expect((await read(TENANT, 'rev')).effectiveDate).toBe('2026-04-11');
  });

  it('apply fills the rest without touching amounts, date, version or updatedAt; the check then reads 0', async () => {
    for (const p of planBackfill(await all(TENANT))) {
      await expect(applyOne(doc, TABLE, p)).resolves.toBe('written');
    }
    expect(await read(TENANT, 'set')).toMatchObject({
      effectiveDate: '2026-04-12',
      debit: 5000,
      date: '2026-11-01',
      version: 1,
      updatedAt: '2026-11-01T00:00:00.000Z',
    });
    expect(await read(TENANT, 'inv')).not.toHaveProperty('effectiveDate');
    expect(planBackfill(await all(TENANT))).toEqual([]);
    expect(await missing(TENANT)).toEqual([]);
  });

  it("another tenant's rows are untouched", async () => {
    expect((await read(OTHER_TENANT, 'set')).effectiveDate).toBeUndefined();
  });
});
