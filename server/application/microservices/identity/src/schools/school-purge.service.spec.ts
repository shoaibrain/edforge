import type { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ACADEMICS_SCHOOL_PREFIXES, FINANCE_SCHOOL_PREFIXES, SchoolPurgeService } from './school-purge.service';
import type { RequestContext } from '../common/entities/base.entity';

const T = 'tenant-1';
const SID = '11111111-1111-4111-8111-000000000007';
const ctx: RequestContext = { userId: 'admin-1', tenantId: T, email: 'a@example.test', globalRole: 'TenantAdmin', jwtToken: 'jwt' };

type Row = { tenantId: string; entityKey: string };

/**
 * By name: jest.setup.js replaces the lib-dynamodb commands with plain
 * `{ type, params }` objects, while the S3 commands stay real classes.
 */
function is(cmd: unknown, name: string): cmd is { input: any } {
  const c = cmd as { type?: string; params?: unknown; input?: unknown; constructor?: { name?: string } };
  if (c?.type === name) {
    c.input ??= c.params;
    return true;
  }
  return c?.constructor?.name === name;
}

/** A fake DynamoDB with three tables; Query answers prefix and index lookups, BatchWrite deletes. */
function fakeDdb(tables: Record<string, Row[]>, index: Record<string, Row[]>) {
  const deleted: Record<string, string[]> = {};
  const send = jest.fn(async (cmd: unknown) => {
    if (is(cmd, 'QueryCommand')) {
      const input = cmd.input;
      if (input.IndexName) return { Items: index[`${input.IndexName}:${input.ExpressionAttributeValues?.[':pk']}`] ?? [] };
      const prefix = input.ExpressionAttributeValues?.[':p'] as string;
      expect(input.ExpressionAttributeValues?.[':t']).toBe(T);
      return { Items: (tables[input.TableName!] ?? []).filter((r) => r.entityKey.startsWith(prefix)) };
    }
    if (is(cmd, 'BatchWriteCommand')) {
      for (const [table, reqs] of Object.entries(cmd.input.RequestItems ?? {}) as Array<[string, any[]]>) {
        (deleted[table] ??= []).push(...reqs.map((r) => (r.DeleteRequest!.Key as Row).entityKey));
      }
      return { UnprocessedItems: {} };
    }
    throw new Error('unexpected command');
  });
  return { send, deleted };
}

function fakeS3(objects: string[]) {
  const deleted: string[] = [];
  const send = jest.fn(async (cmd: unknown) => {
    if (is(cmd, 'ListObjectsV2Command')) {
      expect(cmd.input.Bucket).toBe('assets-bucket');
      return { Contents: objects.filter((k) => k.startsWith(cmd.input.Prefix!)).map((Key) => ({ Key })), IsTruncated: false };
    }
    if (is(cmd, 'DeleteObjectsCommand')) {
      deleted.push(...(cmd.input.Delete?.Objects ?? []).map((o) => o.Key!));
      return {};
    }
    throw new Error('unexpected command');
  });
  return { send, deleted };
}

describe('SchoolPurgeService (R4B-8)', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.ACADEMICS_TABLE_NAME = 'edforge-academics-basic';
    process.env.FINANCE_TABLE_NAME = 'edforge-finance-basic';
    process.env.PDF_ASSETS_BUCKET = 'assets-bucket';
  });
  afterEach(() => { process.env = { ...env }; });

  const row = (entityKey: string): Row => ({ tenantId: T, entityKey });
  const otherSchool = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const identityRows = [
    row(`SCHOOL#${SID}`),
    row(`SCHOOL#${SID}#CONFIG`),
    row(`SCHOOL#${SID}#YEAR#y1`),
    row(`SCHOOL#${SID}#AUDIT#2026-01-01#a1`),
    row(`SCHOOL#${otherSchool}`),
    row(`CALEVENT#${SID}#2027-02-10#DETAIL#school_program.abc.0`),
    row(`CALEVENT#${SID}#2027-02-10#SEEN#school_program.abc.0#u1`),
    row(`CALEVENT#${otherSchool}#2027-02-10#DETAIL#school_program.abc.0`),
  ];
  const academicsRows = [
    ...ACADEMICS_SCHOOL_PREFIXES.map((p) => row(`${p}#${SID}#x`)),
    row(`COURSE#${otherSchool}#c1`),
    row('STUDENT#s1'),
  ];
  const financeRows = [
    ...FINANCE_SCHOOL_PREFIXES.map((p) => row(`${p}#${SID}#x`)),
    row(`INVOICE#${otherSchool}#i1`),
  ];
  const index = {
    [`GSI3:TENANT#${T}#SCHOOL#${SID}`]: [row(`USER#u1#ROLE#${SID}`), row(`USER#u2#ROLE#${SID}`)],
    [`GSI1:TENANT#${T}#SCHOOL#${SID}`]: [row('STAFF#st1#ASSIGN#as1')],
  };
  const objects = [
    `tenants/${T}/schools/${SID}/branding/logo/l.png`,
    `tenants/${T}/academics/students/${SID}/s1/d1`,
    `tenants/${T}/academics/classwork/${SID}/sec/i/a`,
    `tenants/${T}/schools/${otherSchool}/branding/logo/l.png`,
  ];

  function build() {
    const ddb = fakeDdb(
      { 'edforge-identity-basic': identityRows, 'edforge-academics-basic': academicsRows, 'edforge-finance-basic': financeRows },
      index,
    );
    const s3 = fakeS3(objects);
    const dynamo = { getTableName: () => 'edforge-identity-basic', getClient: jest.fn().mockResolvedValue({ send: ddb.send }) };
    const audited = { emit: jest.fn().mockResolvedValue(undefined) };
    const storage = { client: jest.fn().mockResolvedValue({ send: s3.send }) };
    const service = new SchoolPurgeService(dynamo as any, audited as any, storage as any);
    return { service, ddb, s3, audited, dynamo, storage };
  }

  const expectedCounts = {
    identity: 6,
    roleAssignments: 2,
    academics: ACADEMICS_SCHOOL_PREFIXES.length,
    finance: FINANCE_SCHOOL_PREFIXES.length,
    s3Objects: 3,
  };

  it('covers the school records that name students', () => {
    expect(ACADEMICS_SCHOOL_PREFIXES).toEqual(expect.arrayContaining([
      'ADMIT_PRINT', 'CLASS', 'INCIDENT', 'INCIDENT_NOTICE', 'INCIDENT_STUDENT', 'STUDENT_DUPLICATE_DISMISSAL',
    ]));
  });

  it('a dry run counts every prefix and deletes nothing', async () => {
    const { service, ddb, s3, audited } = build();
    await expect(service.purge(SID, true, ctx)).resolves.toEqual({ dryRun: true, counts: expectedCounts });
    expect(ddb.send.mock.calls.some(([c]) => is(c, 'BatchWriteCommand'))).toBe(false);
    expect(s3.deleted).toEqual([]);
    expect(audited.emit).not.toHaveBeenCalled();
  });

  it('a real run deletes every prefix of this school, keeps its audit trail and other schools, and audits counts only', async () => {
    const { service, ddb, s3, audited, dynamo, storage } = build();
    await expect(service.purge(SID, false, ctx)).resolves.toEqual({ dryRun: false, deleted: true, counts: expectedCounts });
    expect(dynamo.getClient).toHaveBeenCalledWith(T, 'jwt');
    expect(storage.client).toHaveBeenCalledWith('jwt');

    expect(ddb.deleted['edforge-academics-basic'].sort()).toEqual(ACADEMICS_SCHOOL_PREFIXES.map((p) => `${p}#${SID}#x`).sort());
    expect(ddb.deleted['edforge-finance-basic'].sort()).toEqual(FINANCE_SCHOOL_PREFIXES.map((p) => `${p}#${SID}#x`).sort());
    const identityDeleted = ddb.deleted['edforge-identity-basic'];
    expect(identityDeleted).toEqual(expect.arrayContaining([
      `USER#u1#ROLE#${SID}`, `USER#u2#ROLE#${SID}`, 'STAFF#st1#ASSIGN#as1', `SCHOOL#${SID}#CONFIG`, `SCHOOL#${SID}#YEAR#y1`, `SCHOOL#${SID}`,
      `CALEVENT#${SID}#2027-02-10#DETAIL#school_program.abc.0`, `CALEVENT#${SID}#2027-02-10#SEEN#school_program.abc.0#u1`,
    ]));
    expect(identityDeleted).toHaveLength(8);
    expect(identityDeleted[identityDeleted.length - 1]).toBe(`SCHOOL#${SID}`);
    expect(s3.deleted.sort()).toEqual(objects.slice(0, 3).sort());

    expect(audited.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({
      schoolId: SID,
      targetEntity: 'SCHOOL',
      action: 'delete',
      severity: 'high',
      changes: expect.arrayContaining([{ field: 'purged.academics', oldValue: expectedCounts.academics, newValue: 0 }]),
    }));
    const changes = audited.emit.mock.calls[0][1].changes as Array<{ oldValue: unknown }>;
    expect(changes.every((c) => typeof c.oldValue === 'number')).toBe(true);
  });

  it('batches deletes 25 at a time and retries unprocessed keys', async () => {
    const { service, ddb } = build();
    let first = true;
    const original = ddb.send.getMockImplementation()!;
    ddb.send.mockImplementation(async (cmd: unknown) => {
      if (is(cmd, 'BatchWriteCommand') && first) {
        first = false;
        const [table, reqs] = Object.entries(cmd.input.RequestItems!)[0] as [string, any[]];
        expect(reqs.length).toBeLessThanOrEqual(25);
        await original(cmd);
        return { UnprocessedItems: { [table]: reqs.slice(0, 1) } };
      }
      return original(cmd);
    });
    await service.purge(SID, false, ctx);
    const batches = ddb.send.mock.calls.filter(([c]) => is(c, 'BatchWriteCommand'));
    expect(batches.every(([c]) => Object.values((c as BatchWriteCommand).input.RequestItems!)[0].length <= 25)).toBe(true);
    expect(ddb.deleted['edforge-academics-basic'].length).toBe(ACADEMICS_SCHOOL_PREFIXES.length + 1);
  });

  it('refuses to run without its table and bucket configuration', async () => {
    delete process.env.FINANCE_TABLE_NAME;
    const { service } = build();
    await expect(service.purge(SID, true, ctx)).rejects.toThrow(/not configured/);
  });
});
