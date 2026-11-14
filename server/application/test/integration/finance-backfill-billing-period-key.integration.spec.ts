/**
 * FIN-2.6 — the billingPeriodKey backfill against a real local DynamoDB:
 * the conditional update is what keeps a re-run, or a row that changed
 * mid-run, from being overwritten, so it is checked against the real engine.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  applyOne,
  planBackfill,
  readInvoices,
  type InvoicePeriodRow,
} from '../../../../scripts/operations/finance-backfill-billing-period-key';
import { needsBillingPeriodKey } from '../../../lib/finance-reconciliation/predicates';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-period-key-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111206';
const OTHER_TENANT = 'aaaaaaaa-1111-4111-8111-111111112206';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222206';

describe('billingPeriodKey backfill (real local DynamoDB)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;

  const invoice = (tenantId: string, id: string, extra: Record<string, unknown>) => ({
    tenantId,
    entityKey: `INVOICE#${SCHOOL}#${id}`,
    entityType: 'INVOICE',
    invoiceId: id,
    invoiceNumber: `INV-${id}`,
    schoolId: SCHOOL,
    version: 3,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  });
  const read = async (tenantId: string, id: string) =>
    (await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId, entityKey: `INVOICE#${SCHOOL}#${id}` } }))).Item!;
  const all = async (tenantId: string) => {
    const rows: InvoicePeriodRow[] = [];
    for await (const r of readInvoices(doc, { table: TABLE, tenant: tenantId })) rows.push(r);
    return rows;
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
      invoice(TENANT, 'legacy-1', { billingPeriod: 'Shrawan २०८२ ' }),
      invoice(TENANT, 'legacy-2', { billingPeriod: 'Computer Lab -  Bhadra 2082' }),
      invoice(TENANT, 'keyed', { billingPeriod: 'Asoj 2082', billingPeriodKey: 'asoj 2082' }),
      invoice(TENANT, 'no-label', {}),
      invoice(OTHER_TENANT, 'other', { billingPeriod: 'Kartik 2082' }),
    ];
    for (const Item of rows) await doc.send(new PutCommand({ TableName: TABLE, Item }));
    await doc.send(
      new PutCommand({
        TableName: TABLE,
        Item: { tenantId: TENANT, entityKey: `INVOICE_NUMBER#${SCHOOL}#INV-x`, entityType: 'INVOICE_NUMBER', billingPeriod: 'not an invoice' },
      }),
    );
  });

  afterAll(async () => {
    try {
      await raw?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    raw?.destroy();
  });

  it('a dry run plans the tenant’s unkeyed invoices only and writes nothing', async () => {
    const rows = await all(TENANT);
    expect(rows.map((r) => r.invoiceId).sort()).toEqual(['keyed', 'legacy-1', 'legacy-2', 'no-label']);
    const plan = planBackfill(rows);
    expect(plan.map((p) => [p.invoiceId, p.billingPeriodKey]).sort()).toEqual([
      ['legacy-1', 'shrawan 2082'],
      ['legacy-2', 'computer lab-bhadra 2082'],
    ]);
    expect((await read(TENANT, 'legacy-1')).billingPeriodKey).toBeUndefined();
  });

  it('a row that changed after it was read is skipped, not given a stale key', async () => {
    const [stale] = planBackfill(await all(TENANT)).filter((p) => p.invoiceId === 'legacy-2');
    await doc.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { tenantId: TENANT, entityKey: stale.entityKey },
        UpdateExpression: 'SET billingPeriod = :p',
        ExpressionAttributeValues: { ':p': 'Computer Lab - Bhadra 2082 (revised)' },
      }),
    );
    await expect(applyOne(doc, TABLE, stale)).resolves.toBe('skipped_changed');
    expect((await read(TENANT, 'legacy-2')).billingPeriodKey).toBeUndefined();
  });

  it('apply fills every planned row, leaves version and updatedAt alone, and a re-run writes nothing', async () => {
    for (const p of planBackfill(await all(TENANT))) {
      await expect(applyOne(doc, TABLE, p)).resolves.toBe('written');
    }
    const filled = await read(TENANT, 'legacy-1');
    expect(filled).toMatchObject({ billingPeriodKey: 'shrawan 2082', version: 3, updatedAt: '2026-01-01T00:00:00.000Z' });
    expect((await read(TENANT, 'legacy-2')).billingPeriodKey).toBe('computer lab-bhadra 2082 (revised)');

    const after = await all(TENANT);
    expect(after.filter(needsBillingPeriodKey)).toEqual([]);
    expect(planBackfill(after)).toEqual([]);

    const [again] = planBackfill([{ ...filled, billingPeriodKey: undefined } as InvoicePeriodRow]);
    await expect(applyOne(doc, TABLE, again)).resolves.toBe('skipped_changed');
  });

  it('another tenant’s rows are untouched', async () => {
    expect((await read(OTHER_TENANT, 'other')).billingPeriodKey).toBeUndefined();
  });
});
