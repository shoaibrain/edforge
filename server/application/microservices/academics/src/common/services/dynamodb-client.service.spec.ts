import { DynamoDBClientService } from './dynamodb-client.service';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * In-memory stand-in for DynamoDBDocumentClient focused on UpdateCommand
 * handling. Supports the `ADD counterValue :delta` update expression with
 * per-tenant+entityKey isolation. Good enough to exercise `atomicIncrement`
 * without SDK-level mocking dependencies.
 */
function fakeClient(): DynamoDBDocumentClient {
  const store = new Map<string, { counterValue: number }>();

  return {
    send: jest.fn(async (cmd: any) => {
      const input = cmd.input ?? cmd.params ?? cmd;
      const key = `${input.Key.tenantId}|${input.Key.entityKey}`;
      const delta = input.ExpressionAttributeValues[':delta'];
      const existing = store.get(key) || { counterValue: 0 };
      existing.counterValue += delta;
      store.set(key, existing);
      return { Attributes: { counterValue: existing.counterValue } };
    }),
  } as unknown as DynamoDBDocumentClient;
}

/** Client whose `send` returns a queued sequence of Query pages. */
function pagedClient(pages: Array<{ Items: any[]; LastEvaluatedKey?: any }>): DynamoDBDocumentClient {
  let i = 0;
  return {
    send: jest.fn(async () => {
      const p = pages[Math.min(i, pages.length - 1)];
      i++;
      return p;
    }),
  } as unknown as DynamoDBDocumentClient;
}

describe('DynamoDBClientService.queryGSIFilled', () => {
  let svc: DynamoDBClientService;
  beforeEach(() => {
    svc = new DynamoDBClientService();
  });

  it('drains underlying pages to fill a dense page when the filter is selective', async () => {
    // Page 1 yields 1 filtered item + a cursor; page 2 yields 5 and exhausts.
    const client = pagedClient([
      { Items: [{ id: 1 }], LastEvaluatedKey: { gsi1pk: 'k', gsi1sk: 's1' } },
      { Items: [{ id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }] },
    ]);
    const res = await svc.queryGSIFilled(client, 'GSI1', 'pk', 'SECTION#', 'begins_with', 'isActive = :a', { ':a': true }, undefined, 50);
    expect(res.items).toHaveLength(6);
    expect(res.hasMore).toBe(false);
    expect(res.lastEvaluatedKey).toBeUndefined();
    expect((client.send as jest.Mock).mock.calls.length).toBe(2);
  });

  it('stops at the target and resumes after the last row returned, not after the read', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ tenantId: 't', entityKey: `e${i}`, gsi1pk: 'k', gsi1sk: `s${i}` }));
    const client = pagedClient([{ Items: many, LastEvaluatedKey: { tenantId: 't', entityKey: 'e59', gsi1pk: 'k', gsi1sk: 's59' } }]);
    const res = await svc.queryGSIFilled(client, 'GSI1', 'pk', 'SECTION#', 'begins_with', undefined, undefined, undefined, 50);
    expect(res.items).toHaveLength(50);
    expect(res.hasMore).toBe(true);
    expect(JSON.parse(Buffer.from(res.lastEvaluatedKey!, 'base64').toString())).toEqual({ tenantId: 't', entityKey: 'e49', gsi1pk: 'k', gsi1sk: 's49' });
    expect((client.send as jest.Mock).mock.calls.length).toBe(1);
  });

  it('returns an empty dense page (hasMore false) when nothing matches', async () => {
    const client = pagedClient([{ Items: [] }]);
    const res = await svc.queryGSIFilled(client, 'GSI1', 'pk', 'SECTION#', 'begins_with', 'isActive = :a', { ':a': true }, undefined, 50);
    expect(res.items).toHaveLength(0);
    expect(res.hasMore).toBe(false);
  });
});

describe('DynamoDBClientService.atomicIncrement', () => {
  let svc: DynamoDBClientService;

  beforeEach(() => {
    svc = new DynamoDBClientService();
  });

  it('returns the post-increment value on first call', async () => {
    const c = fakeClient();
    const v = await svc.atomicIncrement(c, 't1', 'COUNTER#students');
    expect(v).toBe(1);
  });

  it('returns 100 distinct sequential values across 100 parallel calls', async () => {
    const c = fakeClient();
    const results = await Promise.all(
      Array.from({ length: 100 }, () => svc.atomicIncrement(c, 't1', 'COUNTER#students')),
    );
    expect(new Set(results).size).toBe(100);
    expect(Math.min(...results)).toBe(1);
    expect(Math.max(...results)).toBe(100);
  });

  it('partitions counters by tenantId', async () => {
    const c = fakeClient();
    const [a, b] = await Promise.all([
      svc.atomicIncrement(c, 'tenant-a', 'COUNTER#students'),
      svc.atomicIncrement(c, 'tenant-b', 'COUNTER#students'),
    ]);
    expect(a).toBe(1);
    expect(b).toBe(1);
  });

  it('handles 10 tenants × 100 calls each without cross-contamination', async () => {
    const c = fakeClient();
    const tenants = Array.from({ length: 10 }, (_, i) => `tenant-${i}`);
    const perTenantResults: Record<string, number[]> = {};

    await Promise.all(
      tenants.flatMap((tid) => {
        perTenantResults[tid] = [];
        return Array.from({ length: 100 }, () =>
          svc
            .atomicIncrement(c, tid, 'COUNTER#students')
            .then((v) => perTenantResults[tid].push(v)),
        );
      }),
    );

    for (const tid of tenants) {
      expect(new Set(perTenantResults[tid]).size).toBe(100);
      expect(Math.max(...perTenantResults[tid])).toBe(100);
    }
  });

  it('applies extraSet attributes alongside the increment', async () => {
    const c = fakeClient();
    const sendSpy = c.send as jest.Mock;
    await svc.atomicIncrement(c, 't1', 'COUNTER#students', 1, {
      entityType: 'Counter',
      lastIncrementedAt: '2026-04-23T00:00:00Z',
    });

    const sent = sendSpy.mock.calls[0][0];
    const cmd = sent.input ?? sent.params ?? sent;
    expect(cmd.UpdateExpression).toContain('ADD counterValue :delta');
    expect(cmd.UpdateExpression).toContain('SET');
    expect(cmd.ExpressionAttributeNames).toMatchObject({
      '#entityType': 'entityType',
      '#lastIncrementedAt': 'lastIncrementedAt',
    });
    expect(cmd.ExpressionAttributeValues).toMatchObject({
      ':delta': 1,
      ':entityType': 'Counter',
      ':lastIncrementedAt': '2026-04-23T00:00:00Z',
    });
  });

  it('retries once on ConditionalCheckFailedException and then throws', async () => {
    const client = {
      send: jest.fn(async () => {
        const err: any = new Error('conditional check failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }),
    } as unknown as DynamoDBDocumentClient;

    await expect(svc.atomicIncrement(client, 't1', 'COUNTER#x')).rejects.toThrow(/conditional check failed/);
    expect((client.send as jest.Mock).mock.calls.length).toBe(2); // one original + one retry
  });
});

describe('DynamoDBClientService.queryGSI attributes', () => {
  const sent = async (attributes?: readonly string[]) => {
    const send = jest.fn(async (_command: any) => ({ Items: [] }));
    await new DynamoDBClientService().queryGSI(
      { send } as unknown as DynamoDBDocumentClient, 'GSI3', 'pk', 'SCH_ATTEND#', 'begins_with',
      undefined, undefined, undefined, undefined, true, undefined, attributes,
    );
    const command = send.mock.calls[0][0];
    return command.input ?? command.params ?? command;
  };

  it('asks for the named attributes only, by placeholder so reserved words are allowed', async () => {
    expect(await sent(['studentId', 'date', 'status'])).toMatchObject({
      ProjectionExpression: '#p0, #p1, #p2',
      ExpressionAttributeNames: { '#p0': 'studentId', '#p1': 'date', '#p2': 'status' },
    });
  });

  it('reads whole items when none are named', async () => {
    const input = await sent();
    expect(input.ProjectionExpression).toBeUndefined();
    expect(input.ExpressionAttributeNames).toBeUndefined();
  });
});
