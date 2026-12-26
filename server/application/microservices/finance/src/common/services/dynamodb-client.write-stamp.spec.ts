import { describe, expect, it, jest } from '@jest/globals';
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
  const svc = new DynamoDBClientService();

  it.each([
    ['put', (c: never) => svc.putItem(c, row)],
    ['update', (c: never) => svc.updateItem(c, 't-1', 'INVOICE#1', 'SET a = :a', { ':a': 1 })],
    ['delete', (c: never) => svc.deleteItem(c, 't-1', 'INVOICE#1')],
    ['batch', (c: never) => svc.batchWriteItems(c, [{ PutRequest: { Item: row } }])],
    ['transaction', (c: never) => svc.transactWrite(c, [{ Update: { TableName: 'x', Key: row, UpdateExpression: 'SET a = :a' } }])],
  ])('moves on a %s', async (_name, write) => {
    const { client, sent } = fake();
    await write(client);
    expect(sent.map((c) => c.params.Key?.entityKey === 'FINANCE_WRITE_STAMP')).toEqual([true, false, true]);
    expect(stampMoves(sent)[0].params.Key.tenantId).toBe('t-1');
  });

  it('never fails the write when it cannot be moved', async () => {
    const { client } = fake((c) => c.params.Key?.entityKey === 'FINANCE_WRITE_STAMP');
    await expect(svc.transactWrite(client, [{ Put: { TableName: 'x', Item: row } }])).resolves.toBeUndefined();
  });

  it('moves when a write fails, and the failure is the write\u2019s own', async () => {
    const { client, sent } = fake((c) => c.type === 'PutCommand');
    await expect(svc.putItem(client, row)).rejects.toThrow('no');
    expect(stampMoves(sent)).toHaveLength(2);
  });
});
