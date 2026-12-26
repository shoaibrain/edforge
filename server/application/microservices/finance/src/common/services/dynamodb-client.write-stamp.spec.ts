import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { DynamoDBClientService } from './dynamodb-client.service';

// jest.setup.js mocks every command as { type, params }.
type Sent = { type: string; params: Record<string, any> };

function fake(fail: (c: Sent) => boolean = () => false) {
  const sent: Sent[] = [];
  const send = jest.fn(async (c: Sent) => {
    sent.push(c);
    if (fail(c)) throw Object.assign(new Error('no'), { name: 'Throttled' });
    return {};
  });
  return { client: { send } as never, sent };
}

const stampMoves = (sent: Sent[]) => sent.filter((c) => c.params.Key?.entityKey === 'FINANCE_WRITE_STAMP');
const row = { tenantId: 't-1', entityKey: 'INVOICE#1' };

describe('the finance write stamp', () => {
  let svc: DynamoDBClientService;
  beforeEach(() => { svc = new DynamoDBClientService(); });
  afterEach(() => { jest.useRealTimers(); });

  it.each([
    ['put', (c: never) => svc.putItem(c, row)],
    ['update', (c: never) => svc.updateItem(c, 't-1', 'INVOICE#1', 'SET a = :a', { ':a': 1 })],
    ['delete', (c: never) => svc.deleteItem(c, 't-1', 'INVOICE#1')],
    ['batch', (c: never) => svc.batchWriteItems(c, [{ PutRequest: { Item: row } }])],
    ['transaction', (c: never) => svc.transactWrite(c, [{ Update: { TableName: 'x', Key: row, UpdateExpression: 'SET a = :a' } }])],
  ])('moves before a %s', async (_name, write) => {
    const { client, sent } = fake();
    await write(client);
    expect(sent.map((c) => c.params.Key?.entityKey === 'FINANCE_WRITE_STAMP')).toEqual([true, false]);
    expect(stampMoves(sent)[0].params.Key.tenantId).toBe('t-1');
  });

  it('never fails the write when it cannot be moved', async () => {
    const { client } = fake((c) => c.params.Key?.entityKey === 'FINANCE_WRITE_STAMP');
    await expect(svc.transactWrite(client, [{ Put: { TableName: 'x', Item: row } }])).resolves.toBeUndefined();
  });

  it('moves once for writes close together, and again once that has passed', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const { client, sent } = fake();
    for (let i = 0; i < 5; i++) await svc.putItem(client, row);
    expect(stampMoves(sent)).toHaveLength(1);
    expect(stampMoves(sent)[0].params.ExpressionAttributeValues[':until']).toBe(1_020_000);
    jest.setSystemTime(1_010_000);
    await svc.putItem(client, row);
    expect(stampMoves(sent)).toHaveLength(2);
    await svc.putItem(client, { tenantId: 't-2', entityKey: 'INVOICE#1' });
    expect(stampMoves(sent)).toHaveLength(3);
  });

  it('tries a failed move again at the next write', async () => {
    const { client, sent } = fake((c) => c.params.Key?.entityKey === 'FINANCE_WRITE_STAMP');
    await svc.putItem(client, row);
    await svc.putItem(client, row);
    expect(stampMoves(sent)).toHaveLength(2);
  });
});
