/**
 * DynamoDBClientService.query — pagination semantics
 *
 * Pinning the contract the Codex round-3 finding revealed:
 *
 *   `hasMore` is computed ONLY from the underlying `LastEvaluatedKey`,
 *   NOT from `items.length > limit` (the old `Limit: limit + 1` peek
 *   pattern). DynamoDB applies Limit BEFORE FilterExpression, so the
 *   `items.length > limit` heuristic returns FALSE in two distinct
 *   broken cases:
 *     a) DDB stopped at exactly `limit` rows with more data downstream
 *        (LEK set, items.length === limit, old code said hasMore=false)
 *     b) FilterExpression dropped most/all of the `limit + 1` rows
 *        DDB returned (LEK set, items.length << limit, hasMore=false)
 *
 * The new helper drops the peek, asks for exactly `Limit: limit`, and
 * uses `!!LastEvaluatedKey` as the single source of truth. The slice
 * goes away too, closing a separate cursor-position bug where the
 * `limit + 1`-th row's key was returned as the next-page cursor —
 * causing that row to be SKIPPED on the next page.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ConflictException } from '@nestjs/common';
import { DynamoDBClientService } from './dynamodb-client.service';

const mockAssumeRole = jest.fn();
jest.mock('@app/auth/token-vending-machine', () => ({
  TokenVendingMachine: class {
    assumeRole(jwtToken: string, ttl: number) {
      return mockAssumeRole(jwtToken, ttl);
    }
  },
}));

/**
 * The AWS SDK v3 `QueryCommand` exposes its parameters on `.input`
 * but the TypeScript type narrowing here doesn't reach inside the
 * command wrapper consistently. Mirror the defensive pattern used
 * in academics' helper spec.
 */
function sentInputOf(cmd: unknown): any {
  return (cmd as any)?.input ?? (cmd as any)?.params ?? cmd;
}

describe('DynamoDBClientService.query — pagination semantics (Codex round-3 hardening)', () => {
  let service: DynamoDBClientService;
  let mockClient: { send: jest.Mock };

  beforeEach(() => {
    // Skip the constructor's STS client setup by instantiating then
    // overriding the table name — the query method only needs `this.tableName`.
    service = Object.create(DynamoDBClientService.prototype) as DynamoDBClientService;
    (service as any).tableName = 'edforge-finance-test';
    mockClient = { send: jest.fn() };
  });

  it('asks DDB for exactly `limit` rows — not `limit + 1` (no peek pattern)', async () => {
    mockClient.send.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: undefined });

    await service.query(mockClient as any, 'tenant-1', undefined, undefined, undefined, undefined, 50);

    const sentInput = sentInputOf(mockClient.send.mock.calls[0][0]);
    expect(sentInput.Limit).toBe(50);
  });

  it('hasMore=true when LastEvaluatedKey is set, even if items.length < limit (FilterExpression starvation case)', async () => {
    // Simulates: DDB scanned `limit` rows, FilterExpression dropped
    // most of them, LEK is set because DDB stopped due to the Limit
    // (not exhaustion). Pre-fix: hasMore=false (items.length < limit).
    // Post-fix: hasMore=true (LEK present).
    mockClient.send.mockResolvedValueOnce({
      Items: [{ id: 'one-survivor' }],
      LastEvaluatedKey: { tenantId: 't', entityKey: 'k' },
    });

    const result = await service.query(mockClient as any, 'tenant-1', undefined, 'foo = :bar', { ':bar': 'x' }, undefined, 50);

    expect(result.items).toHaveLength(1);
    expect(result.hasMore).toBe(true);
    expect(result.lastEvaluatedKey).toBeDefined();
  });

  it('hasMore=true when items.length === limit and LastEvaluatedKey is set (boundary case the old peek pattern missed)', async () => {
    // Pre-fix asked for 51 rows; if DDB returned exactly 50 with LEK,
    // hasMore was computed as `50 > 50 = false`. Post-fix uses LEK,
    // so hasMore=true correctly.
    mockClient.send.mockResolvedValueOnce({
      Items: Array.from({ length: 50 }, (_, i) => ({ id: i })),
      LastEvaluatedKey: { tenantId: 't', entityKey: 'k' },
    });

    const result = await service.query(mockClient as any, 'tenant-1', undefined, undefined, undefined, undefined, 50);

    expect(result.items).toHaveLength(50);
    expect(result.hasMore).toBe(true);
  });

  it('hasMore=false when LastEvaluatedKey is absent (range exhausted)', async () => {
    mockClient.send.mockResolvedValueOnce({
      Items: Array.from({ length: 30 }, (_, i) => ({ id: i })),
      LastEvaluatedKey: undefined,
    });

    const result = await service.query(mockClient as any, 'tenant-1', undefined, undefined, undefined, undefined, 50);

    expect(result.items).toHaveLength(30);
    expect(result.hasMore).toBe(false);
    expect(result.lastEvaluatedKey).toBeUndefined();
  });

  it('no items are sliced — every row DDB returned reaches the caller (closes the cursor-skip bug)', async () => {
    // Pre-fix: asked for 51 rows, sliced to 50, returned LEK pointing
    // at the 51st row. Next page would skip the 51st row entirely.
    // Post-fix: never asks for >limit, never slices, no skip.
    mockClient.send.mockResolvedValueOnce({
      Items: Array.from({ length: 50 }, (_, i) => ({ id: i })),
      LastEvaluatedKey: { tenantId: 't', entityKey: 'k50' },
    });

    const result = await service.query(mockClient as any, 'tenant-1', undefined, undefined, undefined, undefined, 50);

    expect(result.items).toHaveLength(50);
    expect(result.items[49]).toEqual({ id: 49 });
  });

  it('emits BETWEEN KeyCondition when skBetween is supplied (range push-down)', async () => {
    mockClient.send.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: undefined });

    await service.query(
      mockClient as any,
      'tenant-1',
      undefined, undefined, undefined, undefined, 50, undefined,
      { lower: 'AUDIT#A', upper: 'AUDIT#Z' },
    );

    const sentInput = sentInputOf(mockClient.send.mock.calls[0][0]);
    expect(sentInput.KeyConditionExpression).toBe(
      'tenantId = :tenantId AND entityKey BETWEEN :_skLower AND :_skUpper',
    );
    expect(sentInput.ExpressionAttributeValues).toMatchObject({
      ':_skLower': 'AUDIT#A',
      ':_skUpper': 'AUDIT#Z',
    });
  });

  it('emits begins_with KeyCondition when skPrefix is supplied (backwards-compatible default)', async () => {
    mockClient.send.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: undefined });

    await service.query(mockClient as any, 'tenant-1', 'INVOICE#');

    const sentInput = sentInputOf(mockClient.send.mock.calls[0][0]);
    expect(sentInput.KeyConditionExpression).toBe(
      'tenantId = :tenantId AND begins_with(entityKey, :skPrefix)',
    );
    expect(sentInput.ExpressionAttributeValues).toMatchObject({
      ':skPrefix': 'INVOICE#',
    });
  });

  it('logs a warning + prefers skBetween when both skPrefix and skBetween are supplied', async () => {
    mockClient.send.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: undefined });
    // The constructor sets this; populate it manually since we bypassed construction.
    (service as any).logger = { warn: jest.fn(), log: jest.fn() };

    await service.query(
      mockClient as any,
      'tenant-1',
      'INVOICE#',
      undefined, undefined, undefined, 50, undefined,
      { lower: 'A', upper: 'Z' },
    );

    const sentInput = sentInputOf(mockClient.send.mock.calls[0][0]);
    // skBetween wins
    expect(sentInput.KeyConditionExpression).toContain('BETWEEN');
    expect((service as any).logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/both skPrefix and skBetween/),
    );
  });
});

/**
 * `DynamoDBClientService.queryGSI` — index key conditions.
 *
 * The statement of account reads GSI2 twice with a BETWEEN range: once for the
 * period, once for everything before it. Every figure on the document is a sum
 * over those two reads, so if this helper ever dropped `skBetween` the sweeps
 * would run unbounded across an OVERLOADED partition — GSI2 holds LEDGER,
 * PAYMENT, INVOICE, CREDIT_NOTE, BILLING_ACCOUNT and AGREEMENT rows for the
 * same student, and `PAYMENT#…` sorts after `LEDGER#…` — and the totals would
 * be garbage.
 *
 * `StatementsService`' own specs cannot catch that: they mock this client, so
 * they can only assert the argument was PASSED, not that it was HONORED. These
 * cases close that gap by asserting against the emitted `QueryCommand`.
 */
describe('DynamoDBClientService.queryGSI — index key conditions', () => {
  let service: DynamoDBClientService;
  let mockClient: { send: jest.Mock };

  beforeEach(() => {
    service = Object.create(DynamoDBClientService.prototype) as DynamoDBClientService;
    (service as any).tableName = 'edforge-finance-test';
    (service as any).logger = { warn: jest.fn(), log: jest.fn() };
    mockClient = { send: jest.fn().mockResolvedValue({ Items: [], LastEvaluatedKey: undefined }) };
  });

  it('emits a BETWEEN key condition on the index sort key when skBetween is supplied', async () => {
    await service.queryGSI(
      mockClient as any,
      'GSI2',
      'TENANT#t1#STUDENT#s1',
      undefined,
      'eq',
      undefined, undefined, undefined, undefined, true, undefined,
      { lower: 'LEDGER#2026-11-01', upper: 'LEDGER#2026-11-30~' },
    );

    const sent = sentInputOf(mockClient.send.mock.calls[0][0]);
    expect(sent.IndexName).toBe('GSI2');
    expect(sent.KeyConditionExpression).toBe(
      'gsi2pk = :pkValue AND gsi2sk BETWEEN :_skLower AND :_skUpper',
    );
    expect(sent.ExpressionAttributeValues).toMatchObject({
      ':pkValue': 'TENANT#t1#STUDENT#s1',
      ':_skLower': 'LEDGER#2026-11-01',
      ':_skUpper': 'LEDGER#2026-11-30~',
    });
  });

  it('prefers skBetween over skValue, and says so', async () => {
    await service.queryGSI(
      mockClient as any,
      'GSI2',
      'TENANT#t1#STUDENT#s1',
      'LEDGER#',
      'begins_with',
      undefined, undefined, undefined, undefined, true, undefined,
      { lower: 'LEDGER#', upper: 'LEDGER#2026-11-01' },
    );

    const sent = sentInputOf(mockClient.send.mock.calls[0][0]);
    expect(sent.KeyConditionExpression).toContain('BETWEEN');
    expect(sent.KeyConditionExpression).not.toContain('begins_with');
    expect(sent.ExpressionAttributeValues[':skValue']).toBeUndefined();
    expect((service as any).logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/both skValue and skBetween/),
    );
  });

  it('keeps the caller’s own filter values alongside the range values', async () => {
    // The statement passes `studentAccountId` + `entityType` as a filter while
    // the range bounds the key. A collision would drop one or the other.
    await service.queryGSI(
      mockClient as any,
      'GSI2',
      'TENANT#t1#STUDENT#s1',
      undefined,
      'eq',
      'studentAccountId = :accountId AND entityType = :entityType',
      { ':accountId': 'acc-1', ':entityType': 'LEDGER_ENTRY' },
      undefined, 250, true, undefined,
      { lower: 'LEDGER#', upper: 'LEDGER#2026-11-01' },
    );

    const sent = sentInputOf(mockClient.send.mock.calls[0][0]);
    expect(sent.FilterExpression).toBe(
      'studentAccountId = :accountId AND entityType = :entityType',
    );
    expect(sent.ExpressionAttributeValues).toEqual({
      ':pkValue': 'TENANT#t1#STUDENT#s1',
      ':_skLower': 'LEDGER#',
      ':_skUpper': 'LEDGER#2026-11-01',
      ':accountId': 'acc-1',
      ':entityType': 'LEDGER_ENTRY',
    });
    expect(sent.Limit).toBe(250);
    expect(sent.ScanIndexForward).toBe(true);
  });

  it.each([
    ['begins_with', 'begins_with(gsi2sk, :skValue)'],
    ['gte', 'gsi2sk >= :skValue'],
    ['eq', 'gsi2sk = :skValue'],
  ])('still emits %s when only skValue is supplied', async (op, expected) => {
    await service.queryGSI(
      mockClient as any,
      'GSI2',
      'TENANT#t1#STUDENT#s1',
      'LEDGER#',
      op as 'begins_with' | 'gte' | 'eq',
    );

    const sent = sentInputOf(mockClient.send.mock.calls[0][0]);
    expect(sent.KeyConditionExpression).toBe(`gsi2pk = :pkValue AND ${expected}`);
    expect(sent.ExpressionAttributeValues[':skValue']).toBe('LEDGER#');
  });
});

describe('DynamoDBClientService.getClient — vended client reuse', () => {
  it('assumes the role once per token and tenant across every service instance, and builds the client from those credentials', async () => {
    mockAssumeRole.mockImplementation(async (jwt: string) => JSON.stringify({
      AccessKeyId: `AKID-${jwt}`,
      SecretAccessKey: 'secret',
      SessionToken: 'session',
      Expiration: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }));
    const moduleA = new DynamoDBClientService();
    const moduleB = new DynamoDBClientService();
    (DynamoDBClient as unknown as jest.Mock).mockClear();

    const concurrent = await Promise.all([moduleA, moduleB, moduleA].map((s) => s.getClient('tenant-a', 'jwt-1')));
    const again = await moduleB.getClient('tenant-a', 'jwt-1');
    const otherUser = await moduleA.getClient('tenant-a', 'jwt-2');

    expect(mockAssumeRole).toHaveBeenCalledTimes(2);
    expect(new Set([...concurrent, again]).size).toBe(1);
    expect(otherUser).not.toBe(again);
    expect((DynamoDBClient as unknown as jest.Mock).mock.calls.map(([config]) => config.credentials.accessKeyId))
      .toEqual(['AKID-jwt-1', 'AKID-jwt-2']);
  });
});

describe('DynamoDBClientService — writes with a ledger audit row (FIN-4.6)', () => {
  let service: DynamoDBClientService;
  let mockClient: { send: jest.Mock };
  const auditPut = { Put: { TableName: 'edforge-finance-test', Item: { entityKey: 'AUDIT#FIN#X#1#t#a' }, ConditionExpression: 'attribute_not_exists(entityKey)' } };

  beforeEach(() => {
    service = Object.create(DynamoDBClientService.prototype) as DynamoDBClientService;
    (service as any).tableName = 'edforge-finance-test';
    mockClient = { send: jest.fn() };
  });

  it('putItemWithAudit puts the item and its audit row in one transaction', async () => {
    mockClient.send.mockResolvedValueOnce({});
    await service.putItemWithAudit(mockClient as any, { tenantId: 't', entityKey: 'K' }, auditPut as any);

    // the write stamp, the transaction, the write stamp
    expect(mockClient.send).toHaveBeenCalledTimes(3);
    const sent = sentInputOf(mockClient.send.mock.calls[1][0]);
    expect(sent.TransactItems).toEqual([
      { Put: { TableName: 'edforge-finance-test', Item: { tenantId: 't', entityKey: 'K' } } },
      auditPut,
    ]);
  });

  it('updateItemWithAudit updates and audits in one transaction, then reads the item back consistently', async () => {
    mockClient.send.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({ Item: { entityKey: 'K', version: 2 } });

    const result = await service.updateItemWithAudit(
      mockClient as any, 't', 'K', 'SET #v = #v + :one', { ':one': 1, ':v': 1 }, '#v = :v', { '#v': 'version' }, auditPut as any,
    );

    const tx = sentInputOf(mockClient.send.mock.calls[1][0]);
    expect(tx.TransactItems).toHaveLength(2);
    expect(tx.TransactItems[0].Update).toMatchObject({
      Key: { tenantId: 't', entityKey: 'K' },
      UpdateExpression: 'SET #v = #v + :one',
      ConditionExpression: '#v = :v',
      ExpressionAttributeNames: { '#v': 'version' },
    });
    expect(tx.TransactItems[1]).toBe(auditPut);
    expect(sentInputOf(mockClient.send.mock.calls[3][0])).toMatchObject({ Key: { tenantId: 't', entityKey: 'K' }, ConsistentRead: true });
    expect(result).toEqual({ entityKey: 'K', version: 2 });
  });

  it('updateItemWithAudit turns a failed condition on the item into the same 409 updateItem gives', async () => {
    mockClient.send.mockResolvedValueOnce({}).mockRejectedValueOnce(
      Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      }),
    );

    await expect(
      service.updateItemWithAudit(mockClient as any, 't', 'K', 'SET a = :a', { ':a': 1 }, undefined, undefined, auditPut as any),
    ).rejects.toBeInstanceOf(ConflictException);
    // the write stamp, the refused transaction, the write stamp
    expect(mockClient.send).toHaveBeenCalledTimes(3);
  });

  it('updateItemWithAudit rethrows any other failure, such as a clash on the audit row', async () => {
    const err = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    });
    mockClient.send.mockResolvedValueOnce({}).mockRejectedValueOnce(err);

    await expect(
      service.updateItemWithAudit(mockClient as any, 't', 'K', 'SET a = :a', { ':a': 1 }, undefined, undefined, auditPut as any),
    ).rejects.toBe(err);
  });

  it('updateItemWithAudit commits the extra writes with it, and a failed condition on one of them is a 409 (#536)', async () => {
    const extra = { Update: { TableName: 'x', Key: { tenantId: 't', entityKey: 'P' }, UpdateExpression: 'SET b = :b', ExpressionAttributeValues: { ':b': 2 } } };
    mockClient.send.mockResolvedValueOnce({}).mockRejectedValueOnce(Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    }));
    await expect(
      service.updateItemWithAudit(mockClient as any, 't', 'K', 'SET a = :a', { ':a': 1 }, undefined, undefined, auditPut as any, [extra as any]),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(sentInputOf(mockClient.send.mock.calls[1][0]).TransactItems).toEqual([expect.anything(), auditPut, extra]);
  });
});

describe('DynamoDBClientService.batchGetItems — unprocessed keys', () => {
  let service: DynamoDBClientService;
  let mockClient: { send: jest.Mock };
  const key = (n: number) => ({ tenantId: 't', entityKey: `INVOICE#s#${n}` });

  beforeEach(() => {
    service = Object.create(DynamoDBClientService.prototype) as DynamoDBClientService;
    (service as any).tableName = 'edforge-finance-test';
    mockClient = { send: jest.fn() };
  });

  it('retries the keys DynamoDB did not process and returns every row', async () => {
    mockClient.send
      .mockResolvedValueOnce({
        Responses: { 'edforge-finance-test': [{ id: 1 }] },
        UnprocessedKeys: { 'edforge-finance-test': { Keys: [key(2)] } },
      })
      .mockResolvedValueOnce({ Responses: { 'edforge-finance-test': [{ id: 2 }] } });

    const rows = await service.batchGetItems<{ id: number }>(mockClient as any, [key(1), key(2)]);

    expect(rows.map(r => r.id)).toEqual([1, 2]);
    expect(mockClient.send).toHaveBeenCalledTimes(2);
    expect(sentInputOf(mockClient.send.mock.calls[1][0]).RequestItems['edforge-finance-test'].Keys).toEqual([key(2)]);
  });

  it('gives up after six attempts instead of returning a silently short page', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      mockClient.send.mockResolvedValue({
        Responses: { 'edforge-finance-test': [] },
        UnprocessedKeys: { 'edforge-finance-test': { Keys: [key(1)] } },
      });
      const pending = service.batchGetItems(mockClient as any, [key(1)]);
      const assertion = expect(pending).rejects.toThrow(/1 keys remained unprocessed after 6 retries/);
      await jest.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(mockClient.send).toHaveBeenCalledTimes(6);
    } finally {
      jest.useRealTimers();
    }
  });
});
