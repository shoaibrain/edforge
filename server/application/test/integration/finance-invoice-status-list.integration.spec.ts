/**
 * A school's bills asked for by status come back even behind more paid bills
 * than one request may read (5,000).
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';

import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { CreditNotesService } from '../../microservices/finance/src/credit-notes/credit-notes.service';
import { MoneyRequestsService } from '../../microservices/finance/src/money-requests/money-requests.service';
import { RefundsService } from '../../microservices/finance/src/refunds/refunds.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-statuslist-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110e7';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220e7';
const context = { tenantId: TENANT, userId: 'admin-1', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;

const PAID = 5200;
const PAST = '2020-02-01';
const FUTURE = '2099-02-01';

const rows: Array<Record<string, unknown>> = [];
function seed(status: string, count: number, dueDate: string, tag = status) {
  for (let i = 0; i < count; i++) {
    const id = `${tag}-${String(i).padStart(5, '0')}`;
    rows.push({
      tenantId: TENANT, entityKey: `INVOICE#${SCHOOL}#${id}`, entityType: 'INVOICE',
      invoiceId: id, invoiceNumber: id, schoolId: SCHOOL, studentId: 'student-1', studentName: 'Made-up Student',
      studentAccountId: 'account-1', status, dueDate, issuedDate: '2020-01-01', academicYear: '2083', currency: 'NPR',
      lineItems: [], subtotal: 100, taxTotal: 0, discountTotal: 0, grandTotal: 100, amountPaid: 0, amountDue: 100,
      createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', version: 1,
      gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, gsi1sk: `INVOICE#${status}#${dueDate}`,
    });
  }
}
seed('paid', PAID, FUTURE);
seed('overdue', 3, PAST);
seed('partially_paid', 2, PAST, 'late-part');
seed('partially_paid', 2, FUTURE, 'early-part');
seed('issued', 2, FUTURE);
seed('draft', 2, FUTURE);
// One wanted record behind a full page of others, for the lists that filter after reading.
const others = (prefix: string, row: (id: string) => Record<string, unknown>) => {
  for (let i = 0; i <= 60; i++) {
    const id = `${prefix}-${String(i).padStart(3, '0')}`;
    rows.push({
      tenantId: TENANT, entityKey: `${prefix}#${SCHOOL}#${id}`, schoolId: SCHOOL, createdAt: '2020-01-01T00:00:00.000Z',
      gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, ...row(id),
    });
  }
};
others('REFUND', (id) => ({
  entityType: 'REFUND_REQUEST', refundId: id, status: id.endsWith('060') ? 'pending_approval' : 'completed', gsi1sk: `REFUND#${id}`,
}));
others('CREDIT_NOTE', (id) => ({
  entityType: 'CREDIT_NOTE', creditNoteId: id, status: id.endsWith('060') ? 'pending' : 'applied', type: 'discount', gsi1sk: `CREDIT_NOTE#${id}`,
}));
others('MONEY_REQUEST', (id) => ({
  entityType: 'MONEY_REQUEST', requestId: id, status: 'pending', kind: id.endsWith('000') ? 'void' : 'write_off', gsi1sk: `MONEY_REQUEST#pending#${id}`,
}));
const idsOf = (status: string) => rows.filter((r) => String(r.invoiceId).startsWith(status)).map((r) => r.invoiceId as string);

describe('bills asked for by status, behind more paid bills than one read (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let invoices: InvoicesService;
  let ddb: DynamoDBClientService;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    await raw.send(new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: ['tenantId', 'entityKey', 'gsi1pk', 'gsi1sk'].map((a) => ({ AttributeName: a, AttributeType: 'S' as const })),
      GlobalSecondaryIndexes: [{
        IndexName: 'GSI1',
        KeySchema: [{ AttributeName: 'gsi1pk', KeyType: 'HASH' }, { AttributeName: 'gsi1sk', KeyType: 'RANGE' }],
        Projection: { ProjectionType: 'ALL' },
      }],
    }));
    const doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    for (let i = 0; i < rows.length; i += 25) {
      await doc.send(new BatchWriteCommand({ RequestItems: { [TABLE]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
    process.env.TABLE_NAME = TABLE;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    invoices = new InvoicesService(ddb, {} as any, financeIdentityStub({}) as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  }, 120000);

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE }));
    raw.destroy();
  });

  /** Every page of the list, as the web asks for it. */
  async function all(status: string | string[], limit = 50) {
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await invoices.list(SCHOOL, context, { status, limit, cursor });
      pages.push(page.items.map((i) => i.id));
      expect(page.hasMore).toBe(!!page.lastEvaluatedKey);
      cursor = page.lastEvaluatedKey;
    } while (cursor && pages.length < 200);
    return pages;
  }

  it.each([
    ['overdue', [...idsOf('overdue'), ...idsOf('late-part')]],
    ['draft', idsOf('draft')],
    ['issued', idsOf('issued')],
    ['partially_paid', [...idsOf('late-part'), ...idsOf('early-part')]],
  ])('%s: the first page holds every one and is the last', async (status, expected) => {
    const pages = await all(status);
    expect(pages).toHaveLength(1);
    expect(pages[0].sort()).toEqual([...expected].sort());
  });

  it('Open (issued, part paid and overdue) comes back whole', async () => {
    const pages = await all(['issued', 'partially_paid', 'overdue']);
    expect(pages[0]).toHaveLength(9);
    expect(new Set(pages[0]).size).toBe(9);
  });

  it('one bill at a time, across the status boundaries, repeats and skips nothing', async () => {
    const ids = (await all(['issued', 'partially_paid', 'overdue'], 1)).flat();
    expect(ids).toHaveLength(9);
    expect(new Set(ids).size).toBe(9);
  });

  it('paid bills still page through to the end', async () => {
    const ids = (await all('paid', 1000)).flat();
    expect(new Set(ids).size).toBe(PAID);
    expect(ids).toHaveLength(PAID);
  }, 60000);

  it.each([
    ['refund requests by status', () => new RefundsService(ddb, {} as any, {} as any).list(SCHOOL, context, { status: 'pending_approval' })],
    ['credit notes by status', () => new CreditNotesService(ddb, {} as any, {} as any, {} as any).list(SCHOOL, context, { status: 'pending' })],
    ['money requests by kind', () => new MoneyRequestsService(ddb, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).list(SCHOOL, context, { kind: 'void' })],
  ])('%s: a match behind a full page of others is on the first page', async (_name, read) => {
    const page = await read();
    expect(page.items).toHaveLength(1);
    expect(page.hasMore).toBe(false);
  });
});
