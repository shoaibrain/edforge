/**
 * The second page of the refund request, credit note and money request lists
 * holds exactly what the first one left out.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';

import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { CreditNotesService } from '../../microservices/finance/src/credit-notes/credit-notes.service';
import { MoneyRequestsService } from '../../microservices/finance/src/money-requests/money-requests.service';
import { RefundsService } from '../../microservices/finance/src/refunds/refunds.service';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-secondpage-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110e8';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220e8';
const PK = `TENANT#${TENANT}#SCHOOL#${SCHOOL}`;
const context = { tenantId: TENANT, userId: 'admin-1', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;

const WANTED = 70;
const OTHERS = 260;

type Row = Record<string, unknown>;
const rows: Row[] = [];
const idsFrom = (wanted: boolean, prefix: string) => Array.from(
  { length: wanted ? WANTED : OTHERS },
  (_, i) => `${prefix}-${wanted ? 'w' : 'o'}-${String(i).padStart(3, '0')}`,
);

// Others sort between the wanted rows, so a filtered page reads past them.
function seed(prefix: string, sortPrefix: string, row: (id: string, wanted: boolean) => Row) {
  for (const wanted of [true, false]) {
    idsFrom(wanted, prefix).forEach((id, i) => {
      rows.push({
        tenantId: TENANT, entityKey: `${prefix}#${SCHOOL}#${id}`, schoolId: SCHOOL, createdAt: '2020-01-01T00:00:00.000Z',
        gsi1pk: PK, gsi1sk: `${sortPrefix}${String(i).padStart(3, '0')}-${wanted ? 'w' : 'o'}`, ...row(id, wanted),
      });
    });
  }
}
seed('REFUND', 'REFUND#', (id, wanted) => ({ entityType: 'REFUND_REQUEST', refundId: id, status: wanted ? 'pending_approval' : 'completed' }));
seed('CREDIT_NOTE', 'CREDIT_NOTE#', (id, wanted) => ({
  entityType: 'CREDIT_NOTE', creditNoteId: id, status: wanted ? 'pending' : 'applied', type: wanted ? 'discount' : 'scholarship',
}));
seed('MONEY_REQUEST', 'MONEY_REQUEST#pending#', (id, wanted) => ({
  entityType: 'MONEY_REQUEST', requestId: id, status: 'pending', kind: wanted ? 'void' : 'write_off',
}));

type Page = { items: Array<{ id?: string }>; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean };

describe('the second page of the refund, credit note and money request lists (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let refunds: RefundsService;
  let credits: CreditNotesService;
  let requests: MoneyRequestsService;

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
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    for (let i = 0; i < rows.length; i += 25) {
      await doc.send(new BatchWriteCommand({ RequestItems: { [TABLE]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
    process.env.TABLE_NAME = TABLE;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    refunds = new RefundsService(ddb, {} as any, {} as any);
    credits = new CreditNotesService(ddb, {} as any, {} as any, {} as any);
    requests = new MoneyRequestsService(ddb, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  }, 60000);

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE }));
    raw.destroy();
  });

  const lists: Array<[string, string, string, (cursor?: string) => Promise<Page>, (cursor?: string) => Promise<Page>]> = [
    ['refund requests', 'REFUND', 'REFUND#',
      (cursor) => refunds.list(SCHOOL, context, { status: 'pending_approval', cursor }),
      (cursor) => refunds.list(SCHOOL, context, { limit: 200, cursor })],
    ['credit notes', 'CREDIT_NOTE', 'CREDIT_NOTE#',
      (cursor) => credits.list(SCHOOL, context, { status: 'pending', type: 'discount', cursor }),
      (cursor) => credits.list(SCHOOL, context, { limit: 200, cursor })],
    ['money requests', 'MONEY_REQUEST', 'MONEY_REQUEST#',
      (cursor) => requests.list(SCHOOL, context, { kind: 'void', cursor }),
      (cursor) => requests.list(SCHOOL, context, { limit: 200, cursor })],
  ];

  const ids = (page: Page) => page.items.map((item) => item.id);

  describe.each(lists)('%s', (_name, prefix, sortPrefix, filtered, unfiltered) => {
    it('filtered: the two pages are every match, once each', async () => {
      const first = await filtered();
      expect(first.items).toHaveLength(50);
      expect(first.hasMore).toBe(true);
      const second = await filtered(first.lastEvaluatedKey);
      expect(second.hasMore).toBe(false);
      expect(second.lastEvaluatedKey).toBeUndefined();
      expect([...ids(first), ...ids(second)].sort()).toEqual(idsFrom(true, prefix).sort());
    });

    it('unfiltered: the two pages are the whole list, once each', async () => {
      const first = await unfiltered();
      expect(first.items).toHaveLength(200);
      const second = await unfiltered(first.lastEvaluatedKey);
      expect(second.hasMore).toBe(false);
      expect([...ids(first), ...ids(second)].sort()).toEqual([...idsFrom(true, prefix), ...idsFrom(false, prefix)].sort());
    });

    // A cursor handed out before the list filtered on past one read is DynamoDB's own key.
    it('takes a cursor in the shape DynamoDB returns it', async () => {
      const read = await doc.send(new QueryCommand({
        TableName: TABLE, IndexName: 'GSI1', Limit: 50,
        KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
        ExpressionAttributeValues: { ':pk': PK, ':sk': sortPrefix },
        ScanIndexForward: prefix !== 'MONEY_REQUEST',
      }));
      const cursor = Buffer.from(JSON.stringify(read.LastEvaluatedKey)).toString('base64');
      const next = await unfiltered(cursor);
      const seen = new Set((read.Items ?? []).map((item) => item.entityKey));
      expect(seen.size).toBe(50);
      expect(next.items).toHaveLength(200);
      for (const id of ids(next)) expect(seen.has(`${prefix}#${SCHOOL}#${id}`)).toBe(false);
    });
  });
});
