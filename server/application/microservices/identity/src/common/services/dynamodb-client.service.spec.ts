import { ForbiddenException } from '@nestjs/common';
import { DynamoDBClientService } from './dynamodb-client.service';

/**
 * R1.1 / AUD.3 — cross-tenant `AccessDeniedException` (500) → `403
 * CROSS_TENANT_FORBIDDEN`. The per-tenant ABAC client denies at the IAM layer
 * when a session touches another tenant's partition; that must read as a 403,
 * not a server fault. Only `AccessDeniedException` is remapped — every other
 * error (incl. `ConditionalCheckFailedException`) propagates unchanged.
 */
const accessDenied = Object.assign(new Error('User is not authorized to perform: dynamodb:GetItem'), {
  name: 'AccessDeniedException',
});
const conditionalFailed = Object.assign(new Error('The conditional request failed'), {
  name: 'ConditionalCheckFailedException',
});
const genericError = Object.assign(new Error('kaboom'), { name: 'ResourceNotFoundException' });

const clientThatThrows = (err: unknown) => ({ send: jest.fn().mockRejectedValue(err) }) as any;
const clientThatResolves = (value: unknown) => ({ send: jest.fn().mockResolvedValue(value) }) as any;

describe('DynamoDBClientService — cross-tenant AccessDenied → 403 (R1.1/AUD.3)', () => {
  const svc = new DynamoDBClientService();

  // Every op that runs through the per-tenant ABAC client.
  const ops: Array<[string, (client: any) => Promise<unknown>]> = [
    ['getItem', (c) => svc.getItem(c, 'tenant-b', 'USER#1')],
    ['query', (c) => svc.query(c, 'tenant-b', 'USER#')],
    ['queryGSI', (c) => svc.queryGSI(c, 'gsi1', 'pk-value')],
    ['putItem', (c) => svc.putItem(c, { tenantId: 'tenant-b', entityKey: 'USER#1' })],
    ['updateItem', (c) => svc.updateItem(c, 'tenant-b', 'USER#1', 'SET #x = :x', { ':x': 1 })],
    ['deleteItem', (c) => svc.deleteItem(c, 'tenant-b', 'USER#1')],
    ['batchGetItems', (c) => svc.batchGetItems(c, [{ tenantId: 'tenant-b', entityKey: 'USER#1' }])],
    ['batchGetItemsReportingUnread', (c) => svc.batchGetItemsReportingUnread(c, [{ tenantId: 'tenant-b', entityKey: 'USER#1' }])],
    ['batchWriteItems', (c) => svc.batchWriteItems(c, [{ PutRequest: { Item: { tenantId: 'tenant-b', entityKey: 'USER#1' } } }])],
    ['transactWrite', (c) => svc.transactWrite(c, [{ Delete: { TableName: 't', Key: { tenantId: 'tenant-b', entityKey: 'USER#1' } } }])],
  ];

  describe.each(ops)('%s', (_name, invoke) => {
    it('remaps AccessDeniedException → ForbiddenException with CROSS_TENANT_FORBIDDEN', async () => {
      const err = await invoke(clientThatThrows(accessDenied)).then(
        () => { throw new Error('should have thrown'); },
        (e) => e,
      );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({ errorCode: 'CROSS_TENANT_FORBIDDEN' });
    });

    it('passes ConditionalCheckFailedException through unchanged', async () => {
      await expect(invoke(clientThatThrows(conditionalFailed))).rejects.toBe(conditionalFailed);
    });

    it('passes other errors through unchanged', async () => {
      await expect(invoke(clientThatThrows(genericError))).rejects.toBe(genericError);
    });
  });

  it('returns the item on the happy path (wrapper is transparent on success)', async () => {
    const client = clientThatResolves({ Item: { tenantId: 'tenant-a', entityKey: 'USER#1', name: 'ok' } });
    await expect(svc.getItem(client, 'tenant-a', 'USER#1')).resolves.toMatchObject({ name: 'ok' });
  });

  it('surfaces the requested tenantId under details (GlobalExceptionFilter propagates details)', async () => {
    const err = await svc.getItem(clientThatThrows(accessDenied), 'tenant-b', 'USER#1').catch((e) => e);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      errorCode: 'CROSS_TENANT_FORBIDDEN',
      details: { requestedTenantId: 'tenant-b' },
    });
  });
});

describe('DynamoDBClientService.transactWrite — #1527 runs on the caller\'s tenant client', () => {
  const svc = new DynamoDBClientService();

  it('sends the transaction on the client it is given, not a function-role client', async () => {
    const client = clientThatResolves({});
    const items = [{ Delete: { TableName: 't', Key: { tenantId: 'tenant-a', entityKey: 'STAFF#1#PRIMARY' } } }];
    await svc.transactWrite(client, items as any);
    expect(client.send).toHaveBeenCalledTimes(1);
    const cmd = client.send.mock.calls[0][0];
    expect(cmd.input ?? cmd.params).toEqual({ TransactItems: items });
  });

  it('sends nothing for an empty transaction', async () => {
    const client = clientThatResolves({});
    await svc.transactWrite(client, []);
    expect(client.send).not.toHaveBeenCalled();
  });

  it('passes a cancelled transaction through unchanged', async () => {
    const cancelled = Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException' });
    await expect(svc.transactWrite(clientThatThrows(cancelled), [{ Put: { TableName: 't', Item: { tenantId: 'a', entityKey: 'X' } } }] as any))
      .rejects.toBe(cancelled);
  });
});

describe('DynamoDBClientService.queryGSI key conditions', () => {
  const svc = new DynamoDBClientService();
  const sent = (client: any) => { const cmd = client.send.mock.calls[0][0]; return cmd.input ?? cmd.params; };

  it('keeps the existing begins_with call shape and leaves the scan direction to DynamoDB', async () => {
    const client = clientThatResolves({ Items: [] });
    await svc.queryGSI(client, 'GSI1', 'SCHOOL#s', 'LEAVE#', 'begins_with');
    expect(sent(client)).toMatchObject({ IndexName: 'GSI1', KeyConditionExpression: 'gsi1pk = :pkValue AND begins_with(gsi1sk, :skValue)' });
    expect(sent(client).ScanIndexForward).toBeUndefined();
  });

  it('reads sort keys up to a bound, newest first', async () => {
    const client = clientThatResolves({ Items: [] });
    await svc.queryGSI(client, 'GSI1', 'SCHOOL#s', 'LEAVE#2026-11-30~', 'lte', undefined, undefined, undefined, 500, undefined, { scanIndexForward: false });
    expect(sent(client)).toMatchObject({
      KeyConditionExpression: 'gsi1pk = :pkValue AND gsi1sk <= :skValue',
      ExpressionAttributeValues: { ':pkValue': 'SCHOOL#s', ':skValue': 'LEAVE#2026-11-30~' },
      ScanIndexForward: false,
    });
  });
});

describe('DynamoDBClientService.batchGetItemsReportingUnread', () => {
  const svc = new DynamoDBClientService();
  const key = (n: number) => ({ tenantId: 't', entityKey: `STAFF#${n}` });
  // jest.setup.js mocks the commands as { type, params }.
  const table = (cmd: any) => Object.keys(cmd.params.RequestItems)[0];

  beforeEach(() => jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0 as any; }) as any));
  afterEach(() => jest.restoreAllMocks());

  it('retries the keys left unprocessed until every row is read', async () => {
    const send = jest.fn()
      .mockImplementationOnce(async (cmd: any) => ({ Responses: { [table(cmd)]: [key(1)] }, UnprocessedKeys: { [table(cmd)]: { Keys: [key(2)] } } }))
      .mockImplementationOnce(async (cmd: any) => {
        expect(cmd.params.RequestItems[table(cmd)].Keys).toEqual([key(2)]);
        return { Responses: { [table(cmd)]: [key(2)] } };
      });
    const out = await svc.batchGetItemsReportingUnread({ send } as any, [key(1), key(2)]);
    expect(out).toEqual({ items: [key(1), key(2)], unread: [] });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('returns the keys still unread after the last retry instead of dropping them', async () => {
    const send = jest.fn(async (cmd: any) => ({ Responses: { [table(cmd)]: [] }, UnprocessedKeys: { [table(cmd)]: { Keys: [key(3)] } } }));
    const out = await svc.batchGetItemsReportingUnread({ send } as any, [key(3)], 2);
    expect(out).toEqual({ items: [], unread: [key(3)] });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('asks for at most 100 keys at a time', async () => {
    const send = jest.fn(async (cmd: any) => ({ Responses: { [table(cmd)]: cmd.params.RequestItems[table(cmd)].Keys } }));
    const keys = Array.from({ length: 150 }, (_, i) => key(i));
    const out = await svc.batchGetItemsReportingUnread({ send } as any, keys);
    expect(send.mock.calls.map(([c]: any) => c.params.RequestItems[table(c)].Keys.length)).toEqual([100, 50]);
    expect(out.items).toHaveLength(150);
    expect(out.unread).toEqual([]);
  });

  it('makes no call for no keys', async () => {
    const send = jest.fn();
    expect(await svc.batchGetItemsReportingUnread({ send } as any, [])).toEqual({ items: [], unread: [] });
    expect(send).not.toHaveBeenCalled();
  });
});
