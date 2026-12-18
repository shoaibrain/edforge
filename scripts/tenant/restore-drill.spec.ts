import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertLocalEndpoint, damagePlan, differences, parseDrillArgs, runDrill, seedItems } from './restore-drill';

type Item = Record<string, any>;

/** In-memory DynamoDB: tables keyed tenantId + entityKey, paged Query, BatchWriteItem, Create/DescribeTable. */
function fakeDb(opts: { sabotage?: (table: string, req: any) => boolean } = {}) {
  const tables = new Map<string, Map<string, Item>>();
  const key = (i: Item) => `${i.tenantId.S}|${i.entityKey.S}`;
  const send = jest.fn(async (cmd: any) => {
    const input = cmd.input;
    switch (cmd.constructor.name) {
      case 'DescribeTableCommand':
        if (!tables.has(input.TableName)) throw Object.assign(new Error('no table'), { name: 'ResourceNotFoundException' });
        return {};
      case 'CreateTableCommand':
        tables.set(input.TableName, new Map());
        return {};
      case 'QueryCommand': {
        const t = input.ExpressionAttributeValues[':t'].S;
        const all = [...tables.get(input.TableName)!.values()]
          .filter((i) => i.tenantId.S === t)
          .sort((a, b) => a.entityKey.S.localeCompare(b.entityKey.S));
        const start = input.ExclusiveStartKey ? all.findIndex((i) => i.entityKey.S === input.ExclusiveStartKey.entityKey.S) + 1 : 0;
        const page = all.slice(start, start + 50);
        const items = input.ProjectionExpression ? page.map((i) => ({ tenantId: i.tenantId, entityKey: i.entityKey })) : page.map((i) => JSON.parse(JSON.stringify(i)));
        return { Items: items, ...(start + 50 < all.length && { LastEvaluatedKey: { tenantId: page[page.length - 1].tenantId, entityKey: page[page.length - 1].entityKey } }) };
      }
      case 'BatchWriteItemCommand': {
        for (const [table, reqs] of Object.entries<any[]>(input.RequestItems)) {
          for (const r of reqs) {
            if (opts.sabotage?.(table, r)) continue;
            if (r.PutRequest) tables.get(table)!.set(key(r.PutRequest.Item), JSON.parse(JSON.stringify(r.PutRequest.Item)));
            else tables.get(table)!.delete(key(r.DeleteRequest.Key));
          }
        }
        return { UnprocessedItems: {} };
      }
      default:
        throw new Error(`unexpected ${cmd.constructor.name}`);
    }
  });
  return { db: { send } as any, tables };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'drill-spec-'));
const TABLES = ['identity', 'academics', 'finance'];

describe('restore drill (#1972)', () => {
  it('runs only against a local emulator', () => {
    expect(() => assertLocalEndpoint('http://localhost:4566')).not.toThrow();
    expect(() => assertLocalEndpoint('http://127.0.0.1:8000')).not.toThrow();
    expect(() => assertLocalEndpoint('http://floci:4566')).not.toThrow();
    expect(() => assertLocalEndpoint('https://dynamodb.ap-south-1.amazonaws.com')).toThrow(/never runs against AWS/);
    expect(() => assertLocalEndpoint('https://localhost.evil.example')).toThrow();
    expect(() => parseDrillArgs([])).toThrow(/--endpoint is required/);
    expect(() => parseDrillArgs(['--endpoint', 'http://localhost:4566', '--rows', '5'])).toThrow(/--rows/);
    expect(parseDrillArgs(['--endpoint', 'http://localhost:4566', '--tables', 'a,b'])).toEqual({ endpoint: 'http://localhost:4566', tables: ['a', 'b'], rows: 200, keep: false });
  });

  it('seeds deterministic synthetic rows and damages about a fifth of them', () => {
    const seed = seedItems('t', 'x', 100);
    expect(seed).toEqual(seedItems('t', 'x', 100));
    expect(new Set(seed.map((i) => i.entityKey.S)).size).toBe(100);
    const plan = damagePlan(seed, 't', 'x');
    expect([plan.remove.length, plan.change.length, plan.extra.length]).toEqual([10, 10, 5]);
  });

  it('finds missing, changed and extra rows, whatever the attribute order', () => {
    const a = { tenantId: { S: 't' }, entityKey: { S: 'k1' }, v: { N: '1' }, w: { S: 'x' } };
    const reordered = { w: { S: 'x' }, v: { N: '1' }, entityKey: { S: 'k1' }, tenantId: { S: 't' } };
    expect(differences([a], [reordered])).toEqual([]);
    expect(differences([a], [{ ...a, v: { N: '2' } }])).toEqual(['changed t|k1']);
    expect(differences([a], [])).toEqual(['missing t|k1']);
    expect(differences([], [a])).toEqual(['extra t|k1']);
  });

  it('restores every table to the snapshot, leaves the neighbour alone and cleans up', async () => {
    const { db, tables } = fakeDb();
    let clock = 0;
    const report = await runDrill(db, { tables: TABLES, rows: 120, keep: false }, tmp(), () => (clock += 10));
    expect(report.ok).toBe(true);
    expect(report.neighbourUntouched).toBe(true);
    for (const t of TABLES) expect(report.tables[t]).toEqual({ snapshot: 120, removed: 12, changed: 12, extra: 5, differences: [] });
    expect(report.exportMs).toBeGreaterThan(0);
    for (const t of TABLES) expect(tables.get(t)!.size).toBe(0);
  });

  it('reports a failed restore instead of passing it', async () => {
    // Drop the restore's re-put of any row the damage step deleted, as a broken import would.
    const deleted = new Set<string>();
    const { db } = fakeDb({
      sabotage: (_table, r) => {
        if (r.DeleteRequest) deleted.add(r.DeleteRequest.Key.entityKey.S);
        return !!r.PutRequest && deleted.has(r.PutRequest.Item.entityKey.S);
      },
    });
    const report = await runDrill(db, { tables: ['finance'], rows: 30, keep: false }, tmp());
    expect(report.ok).toBe(false);
    expect(report.tables.finance.differences).toEqual(expect.arrayContaining([expect.stringMatching(/^missing /)]));
  });
});
