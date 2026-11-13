/**
 * FIN-2.19 — the invoice-number claim backfill against a real local
 * DynamoDB, and the service's FIN-2.18 claim against the rows it writes: a
 * backfilled number must be refused exactly as one the service claimed.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import {
  claimOne,
  loadRows,
  planClaims,
} from '../../../../scripts/operations/finance-backfill-invoice-number-claims';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-number-claims-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111219';
const OTHER_TENANT = 'aaaaaaaa-1111-4111-8111-111111112219';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222219';

describe('invoice-number claim backfill (real local DynamoDB)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let invoices: InvoicesService;

  const invoice = (tenantId: string, invoiceId: string, invoiceNumber: string, extra: Record<string, unknown> = {}) => ({
    tenantId,
    entityKey: `INVOICE#${SCHOOL}#${invoiceId}`,
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber,
    schoolId: SCHOOL,
    status: 'issued',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  });
  const claimRow = async (tenantId: string, number: string) =>
    (await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId, entityKey: `INVOICE_NUMBER#${SCHOOL}#${number}` } }))).Item;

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
    process.env.TABLE_NAME = TABLE;
    invoices = new InvoicesService(new DynamoDBClientService(), {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);

    const items = [
      invoice(TENANT, 'legacy-1', 'INV-L-0001'),
      invoice(TENANT, 'legacy-2', 'INV-L-0002', { status: 'cancelled', isActive: false }),
      invoice(TENANT, 'dup-a', 'INV-L-0003', { createdAt: '2026-01-02T00:00:00.000Z' }),
      invoice(TENANT, 'dup-b', 'INV-L-0003', { createdAt: '2026-01-03T00:00:00.000Z' }),
      invoice(TENANT, 'new-1', 'INV-L-0004'),
      { tenantId: TENANT, entityKey: `INVOICE_NUMBER#${SCHOOL}#INV-L-0004`, entityType: 'INVOICE_NUMBER', invoiceId: 'new-1', createdAt: '2026-01-04T00:00:00.000Z' },
      { tenantId: TENANT, entityKey: `INVOICE_NUMBER#${SCHOOL}#INV-L-0009`, entityType: 'INVOICE_NUMBER', invoiceId: 'never-written', createdAt: '2026-01-05T00:00:00.000Z' },
      invoice(OTHER_TENANT, 'other', 'INV-L-0001'),
    ];
    for (const Item of items) await doc.send(new PutCommand({ TableName: TABLE, Item }));
  });

  afterAll(async () => {
    try {
      await raw?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    raw?.destroy();
  });

  it('plans claims for the unique unclaimed numbers and reports the duplicate and the orphan', async () => {
    const { invoices: rows, claims } = await loadRows(doc, { table: TABLE, tenant: TENANT });
    expect(rows).toHaveLength(5);
    expect(rows.find((r) => r.invoiceId === 'legacy-2')).toMatchObject({ status: 'cancelled', isActive: false });
    const plan = planClaims(rows, claims);
    expect(plan.toClaim.map((p) => p.invoiceNumber).sort()).toEqual(['INV-L-0001', 'INV-L-0002']);
    expect(plan.alreadyClaimed).toBe(1);
    expect(plan.duplicates.map((d) => [d.invoiceNumber, d.invoices.map((i) => i.invoiceId)])).toEqual([
      ['INV-L-0003', ['dup-a', 'dup-b']],
    ]);
    expect(plan.orphans.map((o) => o.invoiceId)).toEqual(['never-written']);
    expect(await claimRow(TENANT, 'INV-L-0001')).toBeUndefined();
  });

  it('apply writes the claims; the service then refuses those numbers; a re-run writes nothing', async () => {
    const { invoices: rows, claims } = await loadRows(doc, { table: TABLE, tenant: TENANT });
    for (const p of planClaims(rows, claims).toClaim) {
      await expect(claimOne(doc, TABLE, p, '2026-11-13T00:00:00.000Z')).resolves.toBe('written');
    }
    expect(await claimRow(TENANT, 'INV-L-0001')).toMatchObject({
      entityType: 'INVOICE_NUMBER',
      invoiceId: 'legacy-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'backfill-fin-2-19',
    });
    expect(await claimRow(TENANT, 'INV-L-0003')).toBeUndefined();

    await expect(
      (invoices as any).persistInvoice(
        doc,
        { tenantId: TENANT, schoolId: SCHOOL, studentId: 's', invoiceId: 'fresh', invoiceNumber: 'INV-L-0001', entityKey: `INVOICE#${SCHOOL}#fresh`, entityType: 'INVOICE', createdAt: 'x' },
        { agreementPlan: null, bypassMarker: null, context: { tenantId: TENANT, userId: 'u' } },
      ),
    ).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'DUPLICATE_INVOICE_NUMBER' }) });

    const again = await loadRows(doc, { table: TABLE, tenant: TENANT });
    const replan = planClaims(again.invoices, again.claims);
    expect(replan.toClaim).toEqual([]);
    expect(replan.alreadyClaimed).toBe(3);
    expect(replan.duplicates).toHaveLength(1);
  });

  it('a claim that appeared since the read is not overwritten', async () => {
    const p = { tenantId: TENANT, entityKey: `INVOICE_NUMBER#${SCHOOL}#INV-L-0004`, schoolId: SCHOOL, invoiceNumber: 'INV-L-0004', invoiceId: 'someone-else' };
    await expect(claimOne(doc, TABLE, p, 'now')).resolves.toBe('skipped_exists');
    expect((await claimRow(TENANT, 'INV-L-0004'))?.invoiceId).toBe('new-1');
  });

  it('another tenant’s invoices are untouched', async () => {
    expect(await claimRow(OTHER_TENANT, 'INV-L-0001')).toBeUndefined();
  });
});
