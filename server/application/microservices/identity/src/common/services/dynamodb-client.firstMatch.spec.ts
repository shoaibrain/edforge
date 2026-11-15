import { ServiceUnavailableException } from '@nestjs/common';
import { DynamoDBClientService } from './dynamodb-client.service';

const key = (n: number) => Buffer.from(JSON.stringify({ tenantId: 't', entityKey: `ROW#${n}` })).toString('base64');

/** A `query` over `total` rows read `limit` at a time, where only `hit` (if any) passes the filter. */
function service(total: number, hit?: number) {
  const svc = new DynamoDBClientService();
  const query = jest.fn(async (_c, _t, _p, _f, _v, _n, limit: number, startKey?: { entityKey: string }) => {
    const from = startKey ? Number(startKey.entityKey.split('#')[1]) + 1 : 0;
    const to = Math.min(from + limit, total);
    const items = hit !== undefined && hit >= from && hit < to ? [{ tenantId: 't', entityKey: `ROW#${hit}` }] : [];
    return { items, lastEvaluatedKey: to < total ? key(to - 1) : undefined, hasMore: to < total };
  });
  (svc as any).query = query;
  return { svc, query };
}

describe('DynamoDBClientService.firstMatch (existence checks)', () => {
  it('reads on past a spent read budget instead of answering "none"', async () => {
    const { svc, query } = service(30_000, 29_000);
    expect(await svc.firstMatch({} as any, 't', 'ROW#', { filterExpression: 'x' })).toEqual({ tenantId: 't', entityKey: 'ROW#29000' });
    expect(query.mock.calls.length).toBeGreaterThan(25);
  });

  it('answers "none" only at the end of the prefix', async () => {
    const { svc } = service(12_000);
    expect(await svc.firstMatch({} as any, 't', 'ROW#', { filterExpression: 'x' })).toBeUndefined();
  });

  it('fails with a 503 rather than guess when the prefix is too long to finish', async () => {
    const { svc } = service(10_000_000);
    await expect(svc.firstMatch({} as any, 't', 'ROW#', { filterExpression: 'x' })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
