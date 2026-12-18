import { DeleteCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { classify, MAX_DELETIONS_PER_RUN, parseMode, parseRecycleDays, run, type Deps, type DocumentRow } from './handler';

const NOW = new Date('2026-12-17T00:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const row = (tenantId: string, id: string, extra: Partial<DocumentRow>): DocumentRow => ({
  tenantId, entityKey: `STUDENT_DOCUMENT#s1#${id}`, entityType: 'STUDENT_DOCUMENT', documentId: id,
  status: 'ready', isActive: true, storageKey: `tenants/${tenantId}/documents/sch/student/s1/${id}/v1`,
  createdAt: daysAgo(100), updatedAt: daysAgo(100), version: 3, ...extra,
});

type Cmd = { input: Record<string, any> };
function deps(rows: Record<string, DocumentRow[]>, opts: Partial<Deps> = {}, conditionFails = new Set<string>(), identityOnly: string[] = []) {
  const deletes: Cmd[] = [];
  const objectDeletes: Cmd[] = [];
  const queries: Cmd[] = [];
  const d: Deps = {
    table: 'edforge-academics-basic', identityTable: 'edforge-identity-basic', bucket: 'docs', mode: 'report', recycleDays: 30, now: () => NOW, log: jest.fn(),
    s3: { send: jest.fn(async (cmd: Cmd) => {
      if (cmd instanceof ListObjectsV2Command) {
        return { CommonPrefixes: [...Object.keys(rows).filter((t) => !identityOnly.includes(t)), 'not-a-tenant'].map((t) => ({ Prefix: `tenants/${t}/` })) };
      }
      if (cmd instanceof DeleteObjectCommand) { objectDeletes.push(cmd); return {}; }
      throw new Error('unexpected s3 call');
    }) } as never,
    ddb: { send: jest.fn(async (cmd: Cmd) => {
      if (cmd instanceof ScanCommand) return { Items: [...Object.keys(rows), 'junk'].map((tenantId) => ({ tenantId })) };
      if (cmd instanceof QueryCommand) { queries.push(cmd); return { Items: rows[cmd.input.ExpressionAttributeValues[':t']] ?? [] }; }
      if (cmd instanceof DeleteCommand) {
        if (conditionFails.has(cmd.input.Key.entityKey)) throw Object.assign(new Error('changed'), { name: 'ConditionalCheckFailedException' });
        deletes.push(cmd); return {};
      }
      throw new Error('unexpected ddb call');
    }) } as never,
    ...opts,
  };
  return { d, deletes, objectDeletes, queries };
}

describe('document retention rules (#1850)', () => {
  it('a pending upload goes after a day; one younger stays', () => {
    expect(classify(row(A, 'p', { status: 'pending', createdAt: hoursAgo(25) }), NOW, 30)).toBe('pending-expired');
    expect(classify(row(A, 'p', { status: 'pending', createdAt: hoursAgo(23) }), NOW, 30)).toBe('keep');
  });

  it('a removed document goes only after the recycle window, by removedAt (else updatedAt)', () => {
    expect(classify(row(A, 'r', { isActive: false, removedAt: daysAgo(29) }), NOW, 30)).toBe('keep');
    expect(classify(row(A, 'r', { isActive: false, removedAt: daysAgo(31) }), NOW, 30)).toBe('removed-expired');
    expect(classify(row(A, 'r', { isActive: false, updatedAt: daysAgo(31) }), NOW, 30)).toBe('removed-expired');
    expect(classify(row(A, 'r', { isActive: false, removedAt: daysAgo(31) }), NOW, 60)).toBe('keep');
    expect(classify(row(A, 'r', { isActive: false, removedAt: 'garbage', updatedAt: undefined }), NOW, 30)).toBe('keep');
  });

  it('legal hold always wins; live ready documents are never touched', () => {
    expect(classify(row(A, 'h', { isActive: false, removedAt: daysAgo(400), legalHold: true }), NOW, 30)).toBe('held');
    expect(classify(row(A, 'h', { status: 'pending', createdAt: hoursAgo(48), legalHold: true }), NOW, 30)).toBe('held');
    expect(classify(row(A, 'x', { createdAt: daysAgo(4000) }), NOW, 30)).toBe('keep');
  });

  it('mode is report unless exactly delete; the recycle window is never under 30 days', () => {
    expect(parseMode(undefined)).toBe('report');
    expect(parseMode('DELETE')).toBe('report');
    expect(parseMode('delete')).toBe('delete');
    expect(parseRecycleDays('7')).toBe(30);
    expect(parseRecycleDays('90')).toBe(90);
    expect(parseRecycleDays('abc')).toBe(30);
  });
});

describe('document retention run (#1850)', () => {
  const tenantRows = () => ({
    [A]: [
      row(A, 'pending-old', { status: 'pending', createdAt: hoursAgo(30) }),
      row(A, 'removed-old', { isActive: false, removedAt: daysAgo(45) }),
      row(A, 'removed-new', { isActive: false, removedAt: daysAgo(3) }),
      row(A, 'held', { isActive: false, removedAt: daysAgo(45), legalHold: true }),
      row(A, 'live', {}),
    ],
    [B]: [row(B, 'live-b', {})],
  });

  it('report mode deletes nothing and logs what would go', async () => {
    const { d, deletes, objectDeletes } = deps(tenantRows());
    const res = await run(d);
    expect(deletes).toHaveLength(0);
    expect(objectDeletes).toHaveLength(0);
    const a = res.tenants.find((t) => t.tenantId === A)!;
    expect(a).toMatchObject({ pendingExpired: ['pending-old'], removedExpired: ['removed-old'], held: 1, deleted: 0 });
    expect((d.log as jest.Mock).mock.calls.map((c) => JSON.parse(c[0]).event)).toEqual(['document-retention', 'document-retention-summary']);
  });

  it('reads each tenant only by a Query on its own partition and ignores prefixes that are not tenant ids', async () => {
    const { d, queries } = deps(tenantRows());
    await run(d);
    expect(queries.map((q) => q.input.ExpressionAttributeValues)).toEqual([{ ':t': A, ':p': 'STUDENT_DOCUMENT#' }, { ':t': B, ':p': 'STUDENT_DOCUMENT#' }]);
    expect(queries.every((q) => q.input.KeyConditionExpression === 'tenantId = :t AND begins_with(entityKey, :p)')).toBe(true);
  });

  it('a tenant with no objects in the bucket (only stuck uploads) is found from its identity METADATA row, once', async () => {
    const rows = { [A]: [row(A, 'p', { status: 'pending', createdAt: hoursAgo(30) })], [B]: [] };
    const { d, queries } = deps(rows, { mode: 'delete' }, new Set(), [A]);
    const result = await run(d);
    expect(queries.map((q) => q.input.ExpressionAttributeValues[':t']).sort()).toEqual([A, B].sort());
    expect(result.deleted).toBe(1);
    const scan = (d.ddb.send as jest.Mock).mock.calls.map((c) => c[0]).find((c) => c instanceof ScanCommand).input;
    expect(scan).toMatchObject({ TableName: 'edforge-identity-basic', FilterExpression: 'entityKey = :m', ProjectionExpression: 'tenantId' });
  });

  it('delete mode removes the row on its read version, then the object', async () => {
    const { d, deletes, objectDeletes } = deps(tenantRows(), { mode: 'delete' });
    const res = await run(d);
    expect(res.deleted).toBe(2);
    expect(deletes.map((c) => c.input.Key)).toEqual([
      { tenantId: A, entityKey: 'STUDENT_DOCUMENT#s1#pending-old' }, { tenantId: A, entityKey: 'STUDENT_DOCUMENT#s1#removed-old' },
    ]);
    expect(deletes[0].input.ConditionExpression).toContain('#s = :pending');
    expect(deletes[1].input.ConditionExpression).toContain('isActive = :false');
    expect(deletes.every((c) => c.input.ExpressionAttributeValues[':v'] === 3 && c.input.ConditionExpression.includes('legalHold <> :true'))).toBe(true);
    expect(objectDeletes.map((c) => c.input.Key)).toEqual([
      `tenants/${A}/documents/sch/student/s1/pending-old/v1`, `tenants/${A}/documents/sch/student/s1/removed-old/v1`,
    ]);
  });

  it('delete mode also removes the 96px copy of an original', async () => {
    const t = tenantRows();
    const rows = { ...t, [A]: t[A].map((r) => (r.entityKey.endsWith('removed-old') ? { ...r, storageKey: `${r.storageKey}/original` } : r)) };
    const { d, objectDeletes } = deps(rows, { mode: 'delete' });
    await run(d);
    const keys = objectDeletes.map((c) => c.input.Key);
    expect(keys).toContain(`tenants/${A}/documents/sch/student/s1/removed-old/v1/original`);
    expect(keys).toContain(`tenants/${A}/documents/sch/student/s1/removed-old/v1/derived/w96.jpg`);
    expect(keys.filter((k: string) => k.includes('pending-old'))).toHaveLength(1);
  });

  it('a row changed meanwhile (restored, held, re-versioned) keeps its object', async () => {
    const { d, objectDeletes } = deps(tenantRows(), { mode: 'delete' }, new Set(['STUDENT_DOCUMENT#s1#removed-old']));
    const res = await run(d);
    expect(res.tenants.find((t) => t.tenantId === A)!).toMatchObject({ deleted: 1, changedMeanwhile: 1 });
    expect(objectDeletes).toHaveLength(1);
  });

  it('a foreign row or an object key outside the tenant fails that tenant and deletes nothing more there', async () => {
    const rows = tenantRows();
    rows[A] = [row(B, 'stolen', { status: 'pending', createdAt: hoursAgo(30) }), ...rows[A]];
    const { d, deletes } = deps(rows, { mode: 'delete' });
    const res = await run(d);
    expect(res.errors).toEqual([expect.stringContaining('isolation check failed')]);
    expect(deletes).toHaveLength(0);

    const outside = { [A]: [row(A, 'odd', { status: 'pending', createdAt: hoursAgo(30), storageKey: `tenants/${B}/documents/x` })] };
    const second = deps(outside, { mode: 'delete' });
    const res2 = await run(second.d);
    expect(res2.errors).toEqual([expect.stringContaining('points outside')]);
    expect(second.deletes).toHaveLength(0);
    expect(second.objectDeletes).toHaveLength(0);
  });

  it('stops deleting at the per-run cap', async () => {
    const many = Array.from({ length: MAX_DELETIONS_PER_RUN + 3 }, (_, i) => row(A, `p${i}`, { status: 'pending', createdAt: hoursAgo(30) }));
    const { d, deletes } = deps({ [A]: many }, { mode: 'delete' });
    const res = await run(d);
    expect(deletes).toHaveLength(MAX_DELETIONS_PER_RUN);
    expect(res.capped).toBe(true);
  });
});
