/**
 * ACAD-9.B01 (#1251.1): a message to classroom staff over DynamoDB Local. The
 * send log, one inbox row per person and the audit row land in one
 * transaction; a retry with the same requestId writes nothing more; the inbox
 * reads newest first, a page at a time, for the caller only.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { StaffMessagesService } from '../../microservices/academics/src/messaging/staff-messages.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('staff messages (DynamoDB Local, ACAD-9.B01)', () => {
  const table = uniqueTableName('staff-messages');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const [s1, s2] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', email: 'head@example.test', jwtToken: 'jwt', role: 'User' } as any;
  let svc: StaffMessagesService;
  let staffId = 'st-a';

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStaffMessages: 'on' } });
    for (const level of ['log', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true };
    const identity: any = { getTenantTimezone: async () => 'Asia/Kathmandu', getUserRole: async () => ({ role: 'Teacher', staffId }), getOwnStaffId: async () => ({ failed: false }) };
    svc = new StaffMessagesService(ddb, dataScope, new AcademicAuditService(ddb), identity);
    for (const [sectionId, staff] of [[s1, [{ staffId: 'st-a', classroomPosition: 'TeacherOfRecord' }, { staffId: 'st-b', classroomPosition: 'AssistantTeacher' }]], [s2, [{ staffId: 'st-a', classroomPosition: 'TeacherOfRecord' }]]] as const) {
      await client.send(new PutCommand({ TableName: table, Item: { tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId), entityType: 'SECTION', sectionId, schoolId, isActive: true, staff } }));
    }
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  const rows = async (prefix: string) => (await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': prefix },
  }))).Items ?? [];

  it('writes the log, one inbox row per person and the audit row together; a retry writes nothing more', async () => {
    const requestId = randomUUID();
    const body = { schoolId, sectionIds: [s1, s2], subject: 'Staff meeting', body: 'Please stay after school today.', requestId };
    const first = await svc.send(body, ctx, new Date('2026-11-20T04:00:00.000Z'));
    expect(first.recipients.map((r) => [r.staffId, r.sections.length])).toEqual([['st-a', 2], ['st-b', 1]]);
    const again = await svc.send(body, ctx, new Date('2026-11-20T04:05:00.000Z'));
    expect(again.sendId).toBe(first.sendId);
    expect(again.sentAt).toBe(first.sentAt);

    expect(await rows(`MESSAGE_SEND#${schoolId}#`)).toHaveLength(1);
    expect((await rows(`MESSAGE_INBOX#${schoolId}#`)).map((r) => r.staffId).sort()).toEqual(['st-a', 'st-b']);
    expect((await rows(`AUDIT#ACAD#${schoolId}#`)).map((a) => a.action)).toEqual(['STAFF_MESSAGE_SENT']);
    expect(await svc.get(schoolId, first.sendId, ctx)).toMatchObject({ sendId: first.sendId, counts: { delivered: 2 } });
  });

  it('a dry run writes nothing; the inbox is newest first, paged, and only the caller\'s', async () => {
    await svc.send({ schoolId, sectionIds: [s2], subject: 'Dry', body: 'x', dryRun: true }, ctx);
    expect(await rows(`MESSAGE_SEND#${schoolId}#`)).toHaveLength(1);
    for (let i = 1; i <= 55; i++) {
      await svc.send({ schoolId, sectionIds: [s2], subject: `Note ${i}`, body: 'x' }, ctx, new Date(Date.parse('2026-11-21T00:00:00.000Z') + i * 60_000));
    }
    const page1 = await svc.inbox({ schoolId }, ctx);
    expect(page1.items).toHaveLength(50);
    expect(page1.items[0].subject).toBe('Note 55');
    const page2 = await svc.inbox({ schoolId, cursor: page1.lastEvaluatedKey }, ctx);
    expect(page2.items.map((m) => m.subject)).toEqual(['Note 5', 'Note 4', 'Note 3', 'Note 2', 'Note 1', 'Staff meeting']);
    staffId = 'st-b';
    expect((await svc.inbox({ schoolId }, ctx)).items.map((m) => m.subject)).toEqual(['Staff meeting']);
  });
});
