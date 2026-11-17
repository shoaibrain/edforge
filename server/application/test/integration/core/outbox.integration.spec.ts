/**
 * CORE-5.B00 (DATA-02): the academics outbox against DynamoDB Local — the
 * item commits with the primary write or not at all; it is delivered once; a
 * failure is retried by the sweep when due; a replay after delivery is a no-op.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { newOutboxItem, outboxBackoffMs } from '@app/common-utils';
import { DynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsOutbox } from '../../../microservices/academics/src/common/services/academics-outbox';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000a1';

describe('academics outbox (CORE-5.B00, DynamoDB Local)', () => {
  const table = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let outbox: AcademicsOutbox;
  const read = async (key: string) => (await doc.send(new GetCommand({ TableName: table, Key: { tenantId: T1, entityKey: key } }))).Item;

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    outbox = new AcademicsOutbox(ddb, {});
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw?.destroy();
  });

  it('commits with the primary write, or not at all', async () => {
    const item = newOutboxItem(T1, 'K', { n: 1 });
    await ddb.transactWrite(doc, [
      { Put: { TableName: table, Item: { tenantId: T1, entityKey: 'STUDENT#s1', entityType: 'STUDENT' } } },
      outbox.transactPut(item),
    ]);
    expect(await read(item.entityKey)).toMatchObject({ status: 'pending' });

    const failed = newOutboxItem(T1, 'K', { n: 2 });
    await expect(ddb.transactWrite(doc, [
      { Put: { TableName: table, Item: { tenantId: T1, entityKey: 'STUDENT#s1', entityType: 'STUDENT' }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      outbox.transactPut(failed),
    ])).rejects.toBeDefined();
    expect(await read(failed.entityKey)).toBeUndefined();
  });

  it('delivers once; a replay is a no-op', async () => {
    const item = newOutboxItem(T1, 'K', {});
    await ddb.transactWrite(doc, [outbox.transactPut(item)]);
    const handler = jest.fn().mockResolvedValue(undefined);
    const msg = { version: 1 as const, jobType: 'outbox' as const, tenantId: T1, outboxKey: item.entityKey };
    await expect(outbox.deliver(msg, { K: handler })).resolves.toBe('delivered');
    await expect(outbox.deliver(msg, { K: handler })).resolves.toBe('already-done');
    expect(handler).toHaveBeenCalledTimes(1);
    const row = await read(item.entityKey);
    expect(row).toMatchObject({ status: 'delivered' });
    expect(row?.gsi15pk).toBeUndefined();
  });

  it('a failure is retried by the sweep once its backoff is due', async () => {
    const item = newOutboxItem(T1, 'R', {});
    await ddb.transactWrite(doc, [outbox.transactPut(item)]);
    const handler = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined);
    await outbox.deliver({ version: 1, jobType: 'outbox', tenantId: T1, outboxKey: item.entityKey }, { R: handler });
    expect(await read(item.entityKey)).toMatchObject({ status: 'pending', attempts: 1 });

    const early = await outbox.sweep({ R: handler }, new Date(Date.now() + 1000));
    expect(early.delivered).toBe(0);
    const due = await outbox.sweep({ R: handler }, new Date(Date.now() + outboxBackoffMs(1) + 1000));
    expect(due.delivered).toBe(1);
    expect(await read(item.entityKey)).toMatchObject({ status: 'delivered' });
  });
});
