/** #1981 — school offboarding handler: soft state, export, cancel, and export isolation. */
const ddbSend = jest.fn();
const s3Send = jest.fn();
const snsSend = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/client-dynamodb');
  return { ...actual, DynamoDBClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => ddbSend(...a) })) };
});
jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return { ...actual, S3Client: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => s3Send(...a) })) };
});
jest.mock('@aws-sdk/client-sns', () => {
  const actual = jest.requireActual('@aws-sdk/client-sns');
  return { ...actual, SNSClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => snsSend(...a) })) };
});

import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { readZip } from './zip-reader.test-helper';
import type { OffboardingInput, OffboardingResult } from './offboarding';

const ENV = {
  IDENTITY_TABLE_NAME: 'edforge-identity-basic',
  ACADEMICS_TABLE_NAME: 'edforge-academics-basic',
  FINANCE_TABLE_NAME: 'edforge-finance-basic',
  PLATFORM_TABLE_NAME: 'edforge-platform-basic',
  EXPORT_BUCKET: 'pdfs-bucket',
  DOCUMENTS_BUCKET: 'documents-bucket',
  BRANDING_BUCKET: 'assets-bucket',
  PROVISIONING_ALERT_TOPIC_ARN: 'arn:aws:sns:ap-south-1:111111111111:edforge-provisioning-alerts',
};
const T = 'tenant-1';
const NOW = new Date('2026-12-16T05:00:00.000Z');

type Cmd = { constructor: { name: string }; input: Record<string, any> };
const name = (c: unknown) => (c as Cmd).constructor.name;
const calls = (mock: jest.Mock, ctor: string) => mock.mock.calls.map((c) => c[0] as Cmd).filter((c) => name(c) === ctor);

interface World {
  metadata?: Record<string, unknown> | null;
  record?: Record<string, unknown>;
  /** Identity's request marker; absent = identity never recorded the request. */
  marker?: Record<string, unknown> | null;
  rows: Record<string, Array<Record<string, unknown>>>;
  objects: Record<string, Array<{ key: string; body: string; clean?: boolean }>>;
}

let world: World;
let order: string[];

function install(): void {
  order = [];
  ddbSend.mockImplementation(async (cmd: Cmd) => {
    order.push(`${name(cmd)}:${cmd.input.TableName}`);
    switch (name(cmd)) {
      case 'GetItemCommand':
        if (cmd.input.TableName === 'edforge-platform-basic') return world.record ? { Item: marshall(world.record, { removeUndefinedValues: true }) } : {};
        if (String(cmd.input.Key.entityKey?.S).startsWith('DATA_EXPORT_REQUEST#')) {
          return world.marker ? { Item: marshall({ tenantId: cmd.input.Key.tenantId.S, entityKey: cmd.input.Key.entityKey.S, ...world.marker }) } : {};
        }
        return world.metadata ? { Item: marshall({ tenantId: T, entityKey: 'METADATA', ...world.metadata }) } : {};
      case 'QueryCommand':
        return { Items: (world.rows[cmd.input.TableName] ?? []).map((r) => marshall(r, { removeUndefinedValues: true })) };
      case 'PutItemCommand':
        world.record = unmarshall(cmd.input.Item);
        return {};
      default:
        return {};
    }
  });
  const parts: Buffer[] = [];
  s3Send.mockImplementation(async (cmd: Cmd) => {
    order.push(`${name(cmd)}:${cmd.input.Bucket}`);
    switch (name(cmd)) {
      case 'ListObjectsV2Command':
        return { Contents: (world.objects[cmd.input.Bucket] ?? []).map((o) => ({ Key: o.key, Size: o.body.length })) };
      case 'GetObjectTaggingCommand': {
        const o = world.objects[cmd.input.Bucket].find((x) => x.key === cmd.input.Key)!;
        return { TagSet: o.clean === false ? [{ Key: 'scan', Value: 'infected' }] : [{ Key: 'scan', Value: 'clean' }] };
      }
      case 'GetObjectCommand': {
        const o = world.objects[cmd.input.Bucket].find((x) => x.key === cmd.input.Key)!;
        return { Body: { transformToByteArray: async () => new Uint8Array(Buffer.from(o.body)) } };
      }
      case 'CreateMultipartUploadCommand':
        return { UploadId: 'up-1' };
      case 'UploadPartCommand':
        parts.push(cmd.input.Body as Buffer);
        return { ETag: `"e${cmd.input.PartNumber}"` };
      default:
        return {};
    }
  });
  (s3Send as unknown as { archive: () => Buffer }).archive = () => Buffer.concat(parts);
}
const archive = () => (s3Send as unknown as { archive: () => Buffer }).archive();

function freshRun(): (input: OffboardingInput, deps?: { now?: () => Date; sleep?: (ms: number) => Promise<void> }) => Promise<OffboardingResult> {
  jest.resetModules();
  Object.assign(process.env, ENV);
  return require('./offboarding').run;
}

const sleep = jest.fn(async (ms: number) => { order.push(`sleep:${ms}`); });
const deps = { now: () => NOW, sleep };

function school(): World {
  return {
    metadata: { tenantTag: 'internal-dev', name: 'Test School' },
    rows: {
      'edforge-identity-basic': [
        { tenantId: T, entityKey: 'METADATA', entityType: 'TENANT', name: 'Test School' },
        { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', email: 'a@example.com', gsi1pk: 'EMAIL#a' },
        { tenantId: T, entityKey: 'SESSION#s1', entityType: 'SESSION', refreshTokenHash: 'h' },
        { tenantId: T, entityKey: 'FEED#1', entityType: 'CALENDAR_FEED_TOKEN', tokenHash: 'h' },
      ],
      'edforge-academics-basic': [
        { tenantId: T, entityKey: 'STUDENT#st1', entityType: 'STUDENT', firstName: 'Asha', note: '=cmd()' },
        { tenantId: T, entityKey: 'STUDENT#st2', entityType: 'STUDENT', firstName: 'Bikash', guardians: [{ name: 'Sita' }] },
      ],
      'edforge-finance-basic': [
        { tenantId: T, entityKey: 'INVOICE#i1', entityType: 'INVOICE', amount: 1500 },
        { tenantId: T, entityKey: 'GATEWAY#esewa', entityType: 'GATEWAY_CONFIG', merchantSecret: 's' },
      ],
    },
    objects: {
      'documents-bucket': [
        { key: `tenants/${T}/documents/st1/birth.pdf`, body: 'PDF-1' },
        { key: `tenants/${T}/documents/st2/bad.pdf`, body: 'EVIL', clean: false },
        { key: `tenants/${T}/documents/st1/d1/v1/derived/w96.jpg`, body: 'THUMB' },
      ],
      'assets-bucket': [{ key: `tenants/${T}/schools/s1/branding/logo/a.png`, body: 'PNG' }],
    },
  };
}

beforeEach(() => {
  ddbSend.mockReset();
  s3Send.mockReset();
  snsSend.mockReset().mockResolvedValue({});
  sleep.mockClear();
  world = { ...school(), marker: { requestedBy: 'user-1' } };
  install();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('offboarding start', () => {
  it('goes read-only first, waits out the plan-check cache, then exports everything the school holds', async () => {
    const res = await freshRun()({ action: 'start', tenantId: T, requestedBy: 'ops\nteam' }, deps);
    expect(res.ok).toBe(true);

    const firstPut = order.indexOf('PutItemCommand:edforge-platform-basic');
    expect(firstPut).toBeGreaterThan(-1);
    expect(order.indexOf('sleep:70000')).toBeGreaterThan(firstPut);
    expect(order.findIndex((o) => o.startsWith('QueryCommand'))).toBeGreaterThan(order.indexOf('sleep:70000'));
    const first = calls(ddbSend, 'PutItemCommand')[0].input;
    expect(first.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(unmarshall(first.Item)).toMatchObject({ pk: T, sk: 'OFFBOARDING', state: 'requested', retentionDays: 30, requestedBy: 'ops team', tenantName: 'Test School', version: 1 });

    const files = readZip(archive());
    expect(Object.keys(files).sort()).toEqual([
      'README.txt',
      'academics/STUDENT.csv', 'academics/STUDENT.jsonl',
      'branding/schools/s1/branding/logo/a.png',
      'documents/st1/birth.pdf',
      'finance/INVOICE.csv', 'finance/INVOICE.jsonl',
      'identity/TENANT.csv', 'identity/TENANT.jsonl', 'identity/USER.csv', 'identity/USER.jsonl',
      'manifest.json',
    ]);
    expect(files['academics/STUDENT.csv']).toContain(`'=cmd()`);
    expect(files['academics/STUDENT.jsonl'].trim().split('\n').map((l) => JSON.parse(l))[1]).toEqual({ entityKey: 'STUDENT#st2', entityType: 'STUDENT', firstName: 'Bikash', guardians: [{ name: 'Sita' }] });
    expect(files['identity/USER.jsonl']).not.toContain('gsi1pk');
    expect(files['identity/USER.jsonl']).not.toContain(T);
    const manifest = JSON.parse(files['manifest.json']);
    expect(manifest).toMatchObject({ tenantId: T, purpose: 'offboarding', rowsByDomain: { identity: 2, academics: 2, finance: 1 }, excludedRows: 3 });
    expect(manifest.documents.map((d: { path: string }) => d.path)).toEqual(['documents/st1/birth.pdf', 'branding/schools/s1/branding/logo/a.png']);

    const create = calls(s3Send, 'CreateMultipartUploadCommand')[0].input;
    expect(create.Bucket).toBe('pdfs-bucket');
    expect(create.Key).toMatch(new RegExp(`^tenants/${T}/offboarding-export/20261216T050000Z-[0-9a-f]{8}/edforge-export-2026-12-16\\.zip$`));
    expect(create.Tagging).toBeUndefined();
    expect(calls(s3Send, 'CompleteMultipartUploadCommand')).toHaveLength(1);

    if (!res.ok) throw new Error('refused');
    expect(res.record).toMatchObject({ state: 'exported', deleteNotBefore: '2027-01-15T05:00:00.000Z', version: 2 });
    expect(res.export).toMatchObject({ rows: 5, documents: 2, bucket: 'pdfs-bucket' });
    expect(res.export!.sha256).toMatch(/^[0-9a-f]{64}$/);
    const second = calls(ddbSend, 'PutItemCommand')[1].input;
    expect(second.ConditionExpression).toBe('#v = :v AND #s IN (:requested, :exported)');
    expect(second.ExpressionAttributeValues[':v']).toEqual({ N: '1' });
  });

  it('refuses a production school without confirmProduction and the exact name, and writes nothing', async () => {
    world.metadata = { tenantTag: 'production', name: 'Test School' };
    const run = freshRun();
    expect(await run({ action: 'start', tenantId: T }, deps)).toMatchObject({ ok: false, refused: expect.stringMatching(/confirmProduction/) });
    expect(await run({ action: 'start', tenantId: T, confirmProduction: true, confirmTenantName: 'Other School' }, deps)).toMatchObject({ ok: false, refused: expect.stringMatching(/does not match/) });
    expect(calls(ddbSend, 'PutItemCommand')).toHaveLength(0);
    expect(calls(ddbSend, 'QueryCommand')).toHaveLength(0);
    expect(s3Send).not.toHaveBeenCalled();
    expect(await run({ action: 'start', tenantId: T, confirmProduction: true, confirmTenantName: 'Test School' }, deps)).toMatchObject({ ok: true });
  });

  it('refuses a second start while one is in progress', async () => {
    world.record = { pk: T, sk: 'OFFBOARDING', state: 'exported', version: 2 };
    expect(await freshRun()({ action: 'start', tenantId: T }, deps)).toMatchObject({ ok: false, refused: 'offboarding is already exported for this tenant' });
    expect(calls(ddbSend, 'PutItemCommand')).toHaveLength(0);
  });

  it('may start again after a cancel, conditioned on the cancelled record', async () => {
    world.record = { pk: T, sk: 'OFFBOARDING', state: 'cancelled', version: 3 };
    await freshRun()({ action: 'start', tenantId: T, retentionDays: 7 }, deps);
    const first = calls(ddbSend, 'PutItemCommand')[0].input;
    expect(first.ConditionExpression).toBe('#s = :cancelled AND #v = :v');
    expect(unmarshall(first.Item)).toMatchObject({ state: 'requested', version: 4, retentionDays: 7 });
    expect(world.record).toMatchObject({ state: 'exported', deleteNotBefore: '2026-12-23T05:00:00.000Z' });
  });

  it('returns a refusal when the record changed underneath (conditional write lost)', async () => {
    ddbSend.mockImplementation(async (cmd: Cmd) => {
      if (name(cmd) === 'PutItemCommand') throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
      if (name(cmd) === 'GetItemCommand' && cmd.input.TableName !== 'edforge-platform-basic') return { Item: marshall({ tenantTag: 'internal-dev', name: 'X' }) };
      return {};
    });
    expect(await freshRun()({ action: 'start', tenantId: T }, deps)).toMatchObject({ ok: false, refused: expect.stringMatching(/changed while this ran/) });
  });
});

describe('export isolation', () => {
  it('reads only the tenant partition and only keys under tenants/<tenantId>/', async () => {
    await freshRun()({ action: 'start', tenantId: T }, deps);
    const queries = calls(ddbSend, 'QueryCommand');
    expect(queries.map((q) => q.input.TableName)).toEqual(['edforge-identity-basic', 'edforge-academics-basic', 'edforge-finance-basic']);
    for (const q of queries) {
      expect(q.input.KeyConditionExpression).toBe('tenantId = :t');
      expect(q.input.ExpressionAttributeValues).toEqual({ ':t': { S: T } });
      expect(q.input.IndexName).toBeUndefined();
    }
    expect(calls(ddbSend, 'ScanCommand')).toHaveLength(0);
    for (const l of calls(s3Send, 'ListObjectsV2Command')) expect(l.input.Prefix).toMatch(new RegExp(`^tenants/${T}/`));
    for (const ctor of ['GetObjectCommand', 'GetObjectTaggingCommand', 'CreateMultipartUploadCommand', 'UploadPartCommand', 'PutObjectCommand']) {
      for (const c of calls(s3Send, ctor)) expect(c.input.Key).toMatch(new RegExp(`^tenants/${T}/`));
    }
    for (const g of calls(ddbSend, 'GetItemCommand')) expect(g.input.Key.tenantId?.S ?? g.input.Key.pk?.S).toBe(T);
  });

  it('fails closed when a table returns a row of another tenant: no archive, record stays requested, operator alerted', async () => {
    world.rows['edforge-academics-basic'].push({ tenantId: 'tenant-2', entityKey: 'STUDENT#x', entityType: 'STUDENT', firstName: 'Other' });
    await expect(freshRun()({ action: 'start', tenantId: T }, deps)).rejects.toThrow(/isolation check failed/);
    expect(calls(s3Send, 'CompleteMultipartUploadCommand')).toHaveLength(0);
    expect(calls(s3Send, 'UploadPartCommand')).toHaveLength(0);
    expect(world.record).toMatchObject({ state: 'requested' });
    expect(archive().toString('latin1')).not.toContain('Other');
    expect(calls(snsSend, 'PublishCommand')[0].input.Subject).toMatch(/offboarding start failed/);
  });

  it('fails closed when a listing returns a key outside the tenant prefix', async () => {
    world.objects['documents-bucket'].push({ key: 'tenants/tenant-10/documents/x.pdf', body: 'X' });
    await expect(freshRun()({ action: 'start', tenantId: T }, deps)).rejects.toThrow(/isolation check failed/);
    expect(calls(s3Send, 'CompleteMultipartUploadCommand')).toHaveLength(0);
  });

  it('aborts the multipart upload when a later step fails after parts were sent', async () => {
    world.objects['documents-bucket'] = [{ key: `tenants/${T}/documents/big.bin`, body: 'x'.repeat(9 * 1024 * 1024) }];
    world.objects['assets-bucket'].push({ key: 'tenants/other/logo.png', body: 'Y' });
    await expect(freshRun()({ action: 'start', tenantId: T }, deps)).rejects.toThrow(/isolation check failed/);
    expect(calls(s3Send, 'UploadPartCommand').length).toBeGreaterThan(0);
    expect(calls(s3Send, 'AbortMultipartUploadCommand')).toHaveLength(1);
    expect(calls(s3Send, 'CompleteMultipartUploadCommand')).toHaveLength(0);
  });

  it('never exports a document that has not passed the malware scan', async () => {
    await freshRun()({ action: 'start', tenantId: T }, deps);
    expect(Object.keys(readZip(archive()))).not.toContain('documents/st2/bad.pdf');
  });

  it.each(['../tenant-2', 'tenant-1/../tenant-2', '', 'a', 'tenant*', 'tenant 1'])('refuses tenant id %p before any call', async (bad) => {
    expect(await freshRun()({ action: 'start', tenantId: bad }, deps)).toMatchObject({ ok: false, refused: expect.stringMatching(/tenantId must/) });
    expect(ddbSend).not.toHaveBeenCalled();
    expect(s3Send).not.toHaveBeenCalled();
  });
});

describe('export, cancel, status', () => {
  it('without offboarding: a 7-day copy under data-export, no record written', async () => {
    const res = await freshRun()({ action: 'export', tenantId: T }, deps);
    expect(res).toMatchObject({ ok: true, export: { purpose: 'copy' } });
    const create = calls(s3Send, 'CreateMultipartUploadCommand')[0].input;
    expect(create.Key).toMatch(new RegExp(`^tenants/${T}/data-export/`));
    expect(create.Tagging).toBe('lifecycle=pdf-jobs');
    expect(calls(s3Send, 'PutObjectCommand')[0].input.Tagging).toBe('lifecycle=pdf-jobs');
    expect(calls(ddbSend, 'PutItemCommand')).toHaveLength(0);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('during offboarding: a fresh offboarding archive and the retention window restarts', async () => {
    world.record = {
      pk: T, sk: 'OFFBOARDING', state: 'exported', tenantName: 'Test School', retentionDays: 30, version: 2,
      deleteNotBefore: '2026-12-20T00:00:00.000Z', requestedAt: 'x', requestedBy: 'y', updatedAt: 'x',
    };
    const res = await freshRun()({ action: 'export', tenantId: T }, deps);
    expect(res).toMatchObject({ ok: true, export: { purpose: 'offboarding' }, record: { state: 'exported', deleteNotBefore: '2027-01-15T05:00:00.000Z', version: 3 } });
    expect(calls(s3Send, 'CreateMultipartUploadCommand')[0].input.Key).toMatch(new RegExp(`^tenants/${T}/offboarding-export/`));
  });

  it('cancel lifts the read-only state and removes only this tenant\'s offboarding archives', async () => {
    world.record = { pk: T, sk: 'OFFBOARDING', state: 'exported', version: 2, retentionDays: 30, export: { exportId: 'e' }, deleteNotBefore: 'z' };
    world.objects['pdfs-bucket'] = [{ key: `tenants/${T}/offboarding-export/e/edforge-export.zip`, body: 'Z' }, { key: `tenants/${T}/offboarding-export/e/manifest.json`, body: '{}' }];
    const res = await freshRun()({ action: 'cancel', tenantId: T }, deps);
    expect(res).toMatchObject({ ok: true, record: { state: 'cancelled', cancelledAt: NOW.toISOString(), version: 3 } });
    expect(world.record!.export).toBeUndefined();
    expect(world.record!.deleteNotBefore).toBeUndefined();
    expect(calls(s3Send, 'ListObjectsV2Command')[0].input).toMatchObject({ Bucket: 'pdfs-bucket', Prefix: `tenants/${T}/offboarding-export/` });
    expect(calls(s3Send, 'DeleteObjectsCommand')[0].input.Delete.Objects).toEqual([
      { Key: `tenants/${T}/offboarding-export/e/edforge-export.zip` },
      { Key: `tenants/${T}/offboarding-export/e/manifest.json` },
    ]);
  });

  it('cancel with nothing in progress is refused', async () => {
    world.record = { pk: T, sk: 'OFFBOARDING', state: 'deleted', version: 4 };
    expect(await freshRun()({ action: 'cancel', tenantId: T }, deps)).toMatchObject({ ok: false, refused: 'no offboarding in progress (state: deleted)' });
  });

  it('status returns the record; an unknown action is refused', async () => {
    world.record = { pk: T, sk: 'OFFBOARDING', state: 'requested', version: 1 };
    const run = freshRun();
    expect(await run({ action: 'status', tenantId: T }, deps)).toMatchObject({ ok: true, record: { state: 'requested' } });
    expect(await run({ action: 'delete' as never, tenantId: T }, deps)).toMatchObject({ ok: false, refused: expect.stringMatching(/unknown action/) });
  });
});

describe('school-export (the school asks for its own copy)', () => {
  const REQ = 'req-0001-abcd';

  it('takes the 24-hour window with one conditional write, builds a 7-day copy and records it as ready', async () => {
    const res = await freshRun()({ action: 'school-export', tenantId: T, requestId: REQ, requestedBy: 'user-1' }, deps);
    expect(res).toMatchObject({ ok: true, dataExport: { state: 'ready', requestId: REQ, expiresAt: '2026-12-23T05:00:00.000Z', rows: 5, documents: 2 } });
    const puts = calls(ddbSend, 'PutItemCommand');
    expect(puts).toHaveLength(2);
    expect(puts[0].input.ConditionExpression).toBe(
      'attribute_not_exists(pk) OR startedAt < :cutoff OR requestId = :rid OR #s = :failed OR (#s = :building AND startedAt < :stale)',
    );
    expect(puts[0].input.ExpressionAttributeValues[':cutoff']).toEqual({ S: '2026-12-15T05:00:00.000Z' });
    expect(puts[0].input.ExpressionAttributeValues[':stale']).toEqual({ S: '2026-12-16T04:40:00.000Z' });
    const marker = calls(ddbSend, 'GetItemCommand').find((g) => String(g.input.Key.entityKey?.S).startsWith('DATA_EXPORT_REQUEST#'))!.input;
    expect(marker).toMatchObject({ TableName: 'edforge-identity-basic', ConsistentRead: true, Key: { tenantId: { S: T }, entityKey: { S: `DATA_EXPORT_REQUEST#${REQ}` } } });
    expect(unmarshall(puts[0].input.Item)).toMatchObject({ pk: T, sk: 'DATA_EXPORT', state: 'building', requestedBy: 'user-1' });
    expect(puts[1].input.ConditionExpression).toBe('requestId = :rid');
    for (const p of puts) expect(p.input.TableName).toBe('edforge-platform-basic');
    const create = calls(s3Send, 'CreateMultipartUploadCommand')[0].input;
    expect(create.Key).toMatch(new RegExp(`^tenants/${T}/data-export/`));
    expect(create.Tagging).toBe('lifecycle=pdf-jobs');
    expect(sleep).not.toHaveBeenCalled();
    expect(world.record).toMatchObject({ sk: 'DATA_EXPORT', state: 'ready', archiveKey: create.Key });
  });

  it('a second click inside the window loses the conditional write and builds nothing', async () => {
    ddbSend.mockImplementation(async (cmd: Cmd) => {
      if (name(cmd) === 'PutItemCommand') throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
      if (name(cmd) === 'GetItemCommand') return { Item: marshall({ requestedBy: 'user-1' }) };
      return {};
    });
    expect(await freshRun()({ action: 'school-export', tenantId: T, requestId: REQ }, deps)).toMatchObject({ ok: false, refused: expect.stringMatching(/last 24 hours/) });
    expect(calls(ddbSend, 'QueryCommand')).toHaveLength(0);
    expect(s3Send).not.toHaveBeenCalled();
  });

  it('a failed build marks the row failed (so the school may try again) and throws for the event retry', async () => {
    world.rows['edforge-finance-basic'].push({ tenantId: 'tenant-2', entityKey: 'X', entityType: 'INVOICE' });
    await expect(freshRun()({ action: 'school-export', tenantId: T, requestId: REQ }, deps)).rejects.toThrow(/isolation check failed/);
    expect(world.record).toMatchObject({ state: 'failed', requestId: REQ });
    expect(calls(ddbSend, 'PutItemCommand')[1].input.ConditionExpression).toBe('requestId = :rid');
  });

  it('runs only for a request identity recorded for this tenant, and takes requestedBy from that record', async () => {
    world.marker = null;
    expect(await freshRun()({ action: 'school-export', tenantId: T, requestId: REQ, requestedBy: 'someone-else' }, deps))
      .toMatchObject({ ok: false, refused: 'no matching data export request for this tenant' });
    expect(calls(ddbSend, 'PutItemCommand')).toHaveLength(0);
    expect(s3Send).not.toHaveBeenCalled();
    world.marker = {};
    expect(await freshRun()({ action: 'school-export', tenantId: T, requestId: REQ }, deps))
      .toMatchObject({ ok: false, refused: 'no matching data export request for this tenant' });
    world.marker = { requestedBy: 'user-1' };
    await freshRun()({ action: 'school-export', tenantId: T, requestId: REQ, requestedBy: 'someone-else' }, deps);
    expect(unmarshall(calls(ddbSend, 'PutItemCommand')[0].input.Item)).toMatchObject({ requestedBy: 'user-1' });
  });

  it.each([undefined, '', 'short', 'has/slash-1234'])('refuses a missing or malformed request id %p', async (requestId) => {
    expect(await freshRun()({ action: 'school-export', tenantId: T, requestId }, deps)).toMatchObject({ ok: false, refused: 'school-export needs a requestId' });
    expect(ddbSend).not.toHaveBeenCalled();
  });
});
