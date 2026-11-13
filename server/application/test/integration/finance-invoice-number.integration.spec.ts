/**
 * FIN-2.18 — the invoice-number uniqueness claim against a real local
 * DynamoDB: the conditional write is what refuses a second invoice with the
 * same number at a school, so it is checked against the real engine, not a
 * mock.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-invoice-number-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111218';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222218';

describe('invoice-number uniqueness claim (real local DynamoDB)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let invoices: InvoicesService;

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
    ddb = new DynamoDBClientService();
    invoices = new InvoicesService(ddb, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  });

  afterAll(async () => {
    try {
      await raw?.send(new DeleteTableCommand({ TableName: TABLE }));
    } catch {
      // best-effort cleanup
    }
    raw?.destroy();
  });

  const entity = (invoiceId: string, invoiceNumber: string, schoolId = SCHOOL) =>
    ({
      tenantId: TENANT,
      schoolId,
      studentId: 'student-1',
      invoiceId,
      invoiceNumber,
      entityKey: `INVOICE#${schoolId}#${invoiceId}`,
      entityType: 'INVOICE',
      createdAt: '2026-11-13T00:00:00.000Z',
    }) as any;
  // The claim commits in the same transaction as the invoice (review #1 on #751).
  const claim = (e: any) =>
    (invoices as any).persistInvoice(doc, e, { agreementPlan: null, bypassMarker: null, context: { tenantId: TENANT, userId: 'u' } });
  const invoiceRow = (invoiceId: string) =>
    doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: `INVOICE#${SCHOOL}#${invoiceId}` } }));

  it('the first claim writes the sentinel; a second invoice with the same number is refused with 409', async () => {
    await claim(entity('inv-1', 'INV-AUD-2611-0001'));
    const row = await doc.send(
      new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: `INVOICE_NUMBER#${SCHOOL}#INV-AUD-2611-0001` } }),
    );
    expect(row.Item).toMatchObject({ entityType: 'INVOICE_NUMBER', invoiceId: 'inv-1' });

    await expect(claim(entity('inv-2', 'INV-AUD-2611-0001'))).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'DUPLICATE_INVOICE_NUMBER' }),
    });
    const kept = await doc.send(
      new GetCommand({ TableName: TABLE, Key: { tenantId: TENANT, entityKey: `INVOICE_NUMBER#${SCHOOL}#INV-AUD-2611-0001` } }),
    );
    expect(kept.Item?.invoiceId).toBe('inv-1');
    // The refused invoice was cancelled with its claim: nothing of it was written.
    expect((await invoiceRow('inv-1')).Item).toBeDefined();
    expect((await invoiceRow('inv-2')).Item).toBeUndefined();
  });

  it('the same number at another school, or another number, is free', async () => {
    await claim(entity('inv-3', 'INV-AUD-2611-0002'));
    await claim(entity('inv-4', 'INV-AUD-2611-0001', 'cccccccc-3333-4333-8333-333333333218'));
  });
});
