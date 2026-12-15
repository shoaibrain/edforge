/**
 * ACAD-10.B01 (#1266.3) — the academic audit read: school leaders only, the
 * school's GSI1 audit rows newest first, the filters, the cursor bound to the
 * school, and the role table. The writer's flag-staged put / update /
 * transact are covered here too; rows on DynamoDB Local in
 * academic-audit-coverage.integration.spec.ts.
 */
import { academicAuditQuerySchema } from '@aibrains/shared-types';
import { encodeKey } from '@app/common-utils';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AcademicAuditAccessGuard } from './academic-audit-access.guard';
import { AcademicAuditController } from './academic-audit.controller';
import { AcademicAuditReaderService } from './academic-audit-reader.service';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User', email: 'head@example.test' } as any;
const pk = `TENANT#t#SCHOOL#${SCHOOL}`;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.name);
const row = (n: number, extra: Record<string, unknown> = {}) => ({
  tenantId: 't', entityKey: `AUDIT#ACAD#${SCHOOL}#a${n}`, entityType: 'ACADEMIC_AUDIT', auditId: `a${n}`, schoolId: SCHOOL,
  action: 'GRADE_RECORDED', target: { type: 'Grade', id: `GRADE#s${n}` }, changedBy: 'u', changedAt: `2026-11-0${n}T00:00:00.000Z`,
  changes: [{ field: 'numericGrade', oldValue: null, newValue: 80 }], gsi1pk: pk, gsi1sk: `AUDIT#ACAD#2026-11-0${n}T00:00:00.000Z#a${n}`, ...extra,
});

function build(pages: Array<{ Items: unknown[]; LastEvaluatedKey?: Record<string, unknown> }> = [{ Items: [] }], scopeType = 'school') {
  const send = jest.fn();
  pages.forEach((p) => send.mockResolvedValueOnce(p));
  send.mockResolvedValue({ Items: [] });
  const ddb: any = { getClient: jest.fn().mockResolvedValue({ send }), getTableName: () => 'table' };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ type: scopeType, schoolId: SCHOOL }) };
  return { reader: new AcademicAuditReaderService(ddb, dataScope), send, dataScope };
}

describe('GET /academics/audit (ACAD-10.B01)', () => {
  it('reads the school GSI1 audit rows newest first and maps them without the index keys', async () => {
    const { reader, send } = build([{ Items: [row(2), row(1)] }]);
    const out = await reader.list({ schoolId: SCHOOL }, ctx);
    const input = send.mock.calls[0][0].params;
    expect(input).toMatchObject({
      IndexName: 'GSI1', ScanIndexForward: false,
      KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :prefix)',
      ExpressionAttributeValues: { ':pk': pk, ':prefix': 'AUDIT#ACAD#', ':type': 'ACADEMIC_AUDIT' },
    });
    expect(out.items.map((i) => i.auditId)).toEqual(['a2', 'a1']);
    expect(out.items[0]).not.toHaveProperty('gsi1pk');
    expect(out.items[0]).not.toHaveProperty('tenantId');
    expect(out).toMatchObject({ hasMore: false, partial: false });
  });

  it('never returns the stored actor name, which older rows filled with the actor\'s email', async () => {
    const { reader } = build([{ Items: [{ ...row(1), changedByName: 'teacher@example.test' }] }]);
    const out = await reader.list({ schoolId: SCHOOL }, ctx);
    expect(out.items[0]).not.toHaveProperty('changedByName');
    expect(JSON.stringify(out)).not.toContain('@');
  });

  it('filters by entity, id and action, and narrows the key to a time range', async () => {
    const { reader, send } = build();
    await reader.list({ schoolId: SCHOOL, entity: 'Grade', id: 'GRADE#s1', action: 'GRADE_FINALIZED', from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T00:00:00.000Z' }, ctx);
    const input = send.mock.calls[0][0].params;
    expect(input.KeyConditionExpression).toBe('gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi');
    expect(input.ExpressionAttributeValues).toMatchObject({
      ':lo': 'AUDIT#ACAD#2026-11-01T00:00:00.000Z', ':hi': 'AUDIT#ACAD#2026-11-30T00:00:00.000Z~',
      ':entity': 'Grade', ':id': 'GRADE#s1', ':action': 'GRADE_FINALIZED',
    });
    expect(input.FilterExpression).toBe('entityType = :type AND #target.#type = :entity AND #target.#id = :id AND #action = :action');
  });

  it('a bound given without milliseconds still includes rows in its first and last second', async () => {
    const { reader, send } = build();
    await reader.list({ schoolId: SCHOOL, from: '2026-11-21T00:00:00Z', to: '2026-11-21T23:59:59Z' }, ctx);
    const { ':lo': lo, ':hi': hi } = send.mock.calls[0][0].params.ExpressionAttributeValues;
    expect([lo, hi]).toEqual(['AUDIT#ACAD#2026-11-21T00:00:00.000Z', 'AUDIT#ACAD#2026-11-21T23:59:59.000Z~']);
    for (const changedAt of ['2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.500Z', '2026-11-21T23:59:59.000Z']) {
      const sk = `AUDIT#ACAD#${changedAt}#a1`;
      expect(sk >= lo && sk <= hi).toBe(true);
    }
  });

  it('pages with a cursor at the last row returned, and refuses a cursor for another school', async () => {
    const { reader, send } = build([{ Items: [row(3), row(2), row(1)] }]);
    const out = await reader.list({ schoolId: SCHOOL, limit: 2 }, ctx);
    expect(out).toMatchObject({ hasMore: true });
    const key = JSON.parse(Buffer.from(out.lastEvaluatedKey!, 'base64').toString());
    expect(key).toEqual({ tenantId: 't', entityKey: row(2).entityKey, gsi1pk: pk, gsi1sk: row(2).gsi1sk });
    await reader.list({ schoolId: SCHOOL, cursor: out.lastEvaluatedKey }, ctx);
    expect(send.mock.calls[1][0].params.ExclusiveStartKey).toEqual(key);
    const other = encodeKey({ ...key, gsi1pk: 'TENANT#t#SCHOOL#other' });
    expect(await code(reader.list({ schoolId: SCHOOL, cursor: other }, ctx))).not.toBe('ok');
  });

  it('is read by school-wide scope only; a section-scoped caller is refused', async () => {
    expect(await code(build([{ Items: [] }], 'teacher').reader.list({ schoolId: SCHOOL }, ctx))).toBe('ACADEMIC_AUDIT_SCHOOL_ONLY');
  });

  it('refuses an id without its entity and a reversed range', async () => {
    const { reader } = build();
    expect(await code(reader.list({ schoolId: SCHOOL, id: 'x' }, ctx))).toBe('AUDIT_QUERY_INVALID');
    expect(await code(reader.list({ schoolId: SCHOOL, from: '2026-11-02T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }, ctx))).toBe('AUDIT_QUERY_INVALID');
  });

  it('the query schema needs a school and bounds the limit and the action', () => {
    expect(academicAuditQuerySchema.safeParse({}).success).toBe(false);
    expect(academicAuditQuerySchema.parse({ schoolId: SCHOOL, limit: '20' }).limit).toBe(20);
    expect(academicAuditQuerySchema.safeParse({ schoolId: SCHOOL, limit: '500' }).success).toBe(false);
    expect(academicAuditQuerySchema.safeParse({ schoolId: SCHOOL, action: 'grade; drop' }).success).toBe(false);
  });

  it('role table: reports:view — TenantAdmin, Principal and VicePrincipal', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), { controller: AcademicAuditController, handler: AcademicAuditController.prototype.list, query: { schoolId: SCHOOL } }, async () => undefined);
    expect(Object.keys(out).filter((p) => out[p as keyof typeof out] === 'allow').sort()).toEqual(['Principal', 'TenantAdmin', 'VicePrincipal']);
  });
});

describe('AcademicAuditService put / update / transact behind acadAuditCoverage (ACAD-10.B01)', () => {
  const flags = (mode?: string) => {
    if (mode) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAuditCoverage: mode } });
    else delete process.env.CORE_FLAGS_JSON;
  };
  const event = { schoolId: SCHOOL, action: 'GRADE_RECORDED', target: { type: 'Grade', id: 'GRADE#k' }, after: { numericGrade: 80 } };
  const ddb = () => ({
    getTableName: () => 'table',
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue({ entityKey: 'GRADE#k', version: 2 }),
    getItem: jest.fn().mockResolvedValue({ entityKey: 'GRADE#k', version: 2, readBack: true }),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  });
  afterEach(() => flags());

  it('off: writes exactly as before, with no audit row', async () => {
    flags('off');
    const db = ddb();
    const audit = new AcademicAuditService(db as any);
    await audit.put({} as any, ctx, { entityKey: 'GRADE#k' }, 'attribute_not_exists(entityKey)', event);
    expect(db.putItem).toHaveBeenCalledWith({}, { entityKey: 'GRADE#k' }, 'attribute_not_exists(entityKey)');
    expect(await audit.update({} as any, ctx, 'GRADE#k', 'SET a = :a', { ':a': 1 }, 'version = :v', { '#n': 'n' }, event)).toEqual({ entityKey: 'GRADE#k', version: 2 });
    expect(db.updateItem).toHaveBeenCalledWith({}, 't', 'GRADE#k', 'SET a = :a', { ':a': 1 }, 'version = :v', { '#n': 'n' });
    await audit.transact({} as any, ctx, [{ Put: { TableName: 'table', Item: { a: 1 } } }], [event]);
    expect(db.transactWrite).toHaveBeenCalledWith({}, [{ Put: { TableName: 'table', Item: { a: 1 } } }]);
  });

  it('on: the write and one audit row commit in one transaction; update reads the item back', async () => {
    flags('on');
    const db = ddb();
    const audit = new AcademicAuditService(db as any);
    await audit.put({} as any, ctx, { entityKey: 'GRADE#k' }, undefined, event);
    const [, items] = db.transactWrite.mock.calls[0];
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ Put: { TableName: 'table', Item: { entityKey: 'GRADE#k' } } });
    expect(items[1].Put.Item).toMatchObject({ entityType: 'ACADEMIC_AUDIT', action: 'GRADE_RECORDED', schoolId: SCHOOL, changedBy: 'head-1', gsi1pk: pk });
    expect(items[1].Put.Item.gsi1sk).toMatch(/^AUDIT#ACAD#/);
    expect(await audit.update({} as any, ctx, 'GRADE#k', 'SET a = :a', { ':a': 1 }, 'version = :v', undefined, event)).toMatchObject({ readBack: true });
    expect(db.transactWrite.mock.calls[1][1][0]).toEqual({
      Update: { TableName: 'table', Key: { tenantId: 't', entityKey: 'GRADE#k' }, UpdateExpression: 'SET a = :a', ExpressionAttributeValues: { ':a': 1 }, ConditionExpression: 'version = :v' },
    });
    expect(db.getItem).toHaveBeenCalledWith({}, 't', 'GRADE#k', true);
    expect(db.putItem).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('on: a failed condition on the write throws ConditionalCheckFailedException, as the plain write did', async () => {
    flags('on');
    const db = ddb();
    db.transactWrite.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] }));
    const audit = new AcademicAuditService(db as any);
    expect(await code(audit.put({} as any, ctx, { entityKey: 'GRADE#k' }, 'attribute_not_exists(entityKey)', event))).toBe('ConditionalCheckFailedException');
    db.transactWrite.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ValidationError' }] }));
    expect(await code(audit.put({} as any, ctx, { entityKey: 'GRADE#k' }, undefined, event))).toBe('TransactionCanceledException');
  });
});

describe('GET /academics/audit?scope=mine', () => {
  it('lets a section-scoped caller read only their own rows', async () => {
    const { reader, send } = build([{ Items: [row(1, { changedBy: ctx.userId })] }], 'section');
    const out = await reader.list({ schoolId: SCHOOL }, ctx, { mine: true });
    expect(out.items).toHaveLength(1);
    const input = send.mock.calls[0][0].params;
    expect(input.FilterExpression).toContain('#changedBy = :me');
    expect(input.ExpressionAttributeValues[':me']).toBe(ctx.userId);
  });

  it('still refuses a section-scoped caller without mine', async () => {
    const { reader } = build([{ Items: [] }], 'section');
    expect(await code(reader.list({ schoolId: SCHOOL }, ctx))).toBe('ACADEMIC_AUDIT_SCHOOL_ONLY');
  });

  it('guard lets scope=mine through without the permission check and delegates otherwise', async () => {
    const fake: any = { canActivate: jest.fn().mockResolvedValue(false) };
    const guard = new AcademicAuditAccessGuard(fake);
    const execCtx = (query: Record<string, unknown>): any => ({ switchToHttp: () => ({ getRequest: () => ({ query }) }) });

    expect(guard.canActivate(execCtx({ scope: 'mine' }))).toBe(true);
    expect(fake.canActivate).not.toHaveBeenCalled();

    const result = guard.canActivate(execCtx({}));
    expect(fake.canActivate).toHaveBeenCalledTimes(1);
    expect(await result).toBe(false);
  });
});
