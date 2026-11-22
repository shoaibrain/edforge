import { randomUUID } from 'crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { AcademicAuditReaderService } from '../../microservices/academics/src/audit/academic-audit-reader.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

/**
 * ACAD-10.B01 — the flag-staged audited writes and the audit read, on
 * DynamoDB Local: with acadAuditCoverage on, a put or update commits its
 * audit row with it, a failed condition writes neither, and the read pages a
 * school's rows newest first with its filters; off, nothing is audited.
 */
describe('academic audit coverage and read (DynamoDB Local, ACAD-10.B01)', () => {
  const table = uniqueTableName('academic-audit-read');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const context = { tenantId, userId: 'head-1', email: 'head@example.test', role: 'User', jwtToken: '' };
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  let audit: AcademicAuditService;
  let reader: AcademicAuditReaderService;
  const flags = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAuditCoverage: mode } }); };
  const event = (id: string, action = 'GRADE_RECORDED') => ({ schoolId, action, target: { type: 'Grade', id }, before: { numericGrade: null }, after: { numericGrade: 80 } });
  const get = (entityKey: string) => client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } })).then((r) => r.Item);
  const all = async (query: Record<string, unknown> = {}) => {
    const items: Array<{ action: string; target: { id: string } }> = [];
    let cursor: string | undefined;
    do {
      const page = await reader.list({ schoolId, limit: 2, ...query, ...(cursor && { cursor }) } as never, context as never);
      items.push(...page.items);
      cursor = page.lastEvaluatedKey;
    } while (cursor);
    return items;
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    audit = new AcademicAuditService(ddb);
    const scoped = Object.assign(Object.create(ddb), { getClient: async () => client });
    reader = new AcademicAuditReaderService(scoped, { resolveScope: async () => ({ type: 'school', schoolId }) } as never);
  });

  afterAll(async () => {
    process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
    await deleteCoreTable(raw, table);
  });

  it('off: the write lands without an audit row', async () => {
    flags('off');
    await audit.put(client, context as never, { tenantId, entityKey: 'GRADE#off', version: 1 }, undefined, event('GRADE#off'));
    expect(await get('GRADE#off')).toMatchObject({ version: 1 });
    expect(await all()).toEqual([]);
  });

  it('on: put, update and transact each commit one audit row with the change; a failed condition writes neither', async () => {
    flags('on');
    await audit.put(client, context as never, { tenantId, entityKey: 'GRADE#a', version: 1, numericGrade: 70 }, 'attribute_not_exists(entityKey)', event('GRADE#a'));
    await expect(audit.put(client, context as never, { tenantId, entityKey: 'GRADE#a', version: 9 }, 'attribute_not_exists(entityKey)', event('GRADE#a')))
      .rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });

    const updated = await audit.update<{ version: number; numericGrade: number }>(
      client, context as never, 'GRADE#a', 'SET numericGrade = :g, version = version + :one', { ':g': 85, ':one': 1, ':v': 1 }, 'version = :v', undefined,
      event('GRADE#a', 'GRADE_FINALIZED'),
    );
    expect(updated).toMatchObject({ version: 2, numericGrade: 85 });
    await expect(audit.update(client, context as never, 'GRADE#a', 'SET numericGrade = :g', { ':g': 1, ':v': 1 }, 'version = :v', undefined, event('GRADE#a')))
      .rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(await get('GRADE#a')).toMatchObject({ version: 2, numericGrade: 85 });

    await audit.transact(client, context as never, [{ Put: { TableName: table, Item: { tenantId, entityKey: 'SSA#b', isActive: true } } }], [{
      schoolId, action: 'SECTION_STUDENT_ENROLLED', target: { type: 'StudentSectionAssociation', id: 'SSA#b' }, after: { isActive: true },
    }]);

    const rows = await all();
    expect(rows.map((r) => r.action)).toEqual(['SECTION_STUDENT_ENROLLED', 'GRADE_FINALIZED', 'GRADE_RECORDED']);
    expect(rows[2]).toMatchObject({ changedBy: 'head-1', changes: [{ field: 'numericGrade', oldValue: null, newValue: 80 }] });
  });

  it('the read filters by entity and id, and by action, across pages', async () => {
    flags('on');
    for (let i = 0; i < 5; i++) {
      await audit.put(client, context as never, { tenantId, entityKey: `GRADE#p${i}` }, undefined, event(i % 2 ? 'GRADE#odd' : 'GRADE#even'));
    }
    expect((await all({ entity: 'Grade', id: 'GRADE#odd' })).length).toBe(2);
    expect((await all({ entity: 'Grade', id: 'GRADE#even' })).length).toBe(3);
    expect((await all({ action: 'SECTION_STUDENT_ENROLLED' })).map((r) => r.target.id)).toEqual(['SSA#b']);
    expect((await all({ entity: 'StudentSectionAssociation' })).length).toBe(1);
    expect(await all({ from: '2000-01-01T00:00:00.000Z', to: '2000-12-31T00:00:00.000Z' })).toEqual([]);
    expect((await all({ from: '2000-01-01T00:00:00.000Z' })).length).toBe(8);
  });

  it("another school's rows are not read", async () => {
    flags('on');
    const other = randomUUID();
    await audit.put(client, context as never, { tenantId, entityKey: 'GRADE#other' }, undefined, { ...event('GRADE#other'), schoolId: other });
    expect((await all()).some((r) => r.target.id === 'GRADE#other')).toBe(false);
    await client.send(new PutCommand({ TableName: table, Item: { tenantId, entityKey: 'NOT_AUDIT', gsi1pk: `TENANT#${tenantId}#SCHOOL#${schoolId}`, gsi1sk: 'AUDIT#ACAD#9999', entityType: 'OTHER' } }));
    expect((await all()).length).toBe(8);
  });
});
