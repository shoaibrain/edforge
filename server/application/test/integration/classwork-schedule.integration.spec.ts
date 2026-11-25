/**
 * ACAD-8.B08 (#1252.5): scheduled publish and attachments over DynamoDB
 * Local. A scheduled item and its due outbox item commit together; the
 * publisher (through the real outbox delivery) publishes it once; a
 * rescheduled item's earlier outbox item does nothing. Attachments go
 * pending → ready → removed on the item row (S3 is stubbed).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsOutbox } from '../../microservices/academics/src/common/services/academics-outbox';
import { ClassworkService } from '../../microservices/academics/src/classwork/classwork.service';
import { ClassworkAttachmentsService } from '../../microservices/academics/src/classwork/classwork-attachments.service';
import { PUBLISH_SCHEDULED_CLASSWORK, ScheduledClassworkPublisher } from '../../microservices/academics/src/classwork/scheduled-publish';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('classwork schedule and attachments (DynamoDB Local, ACAD-8.B08)', () => {
  const table = uniqueTableName('classwork-schedule');
  const tenantId = randomUUID();
  const [schoolId, sectionId] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'teacher-1', jwtToken: 'jwt', role: 'User' } as any;
  const noop = new Proxy({}, { get: () => async () => undefined });
  let ddb: DynamoDBClientService;
  let classwork: ClassworkService;

  const outboxItems = async () => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'OUTBOX#' },
  }))).Items ?? []).filter((i) => i.kind === PUBLISH_SCHEDULED_CLASSWORK);
  const deliverAt = (at: string, outboxKey: string) => new AcademicsOutbox(ddb).deliver({ version: 1, jobType: 'outbox', tenantId, outboxKey }, {
    [PUBLISH_SCHEDULED_CLASSWORK]: async (item) => { await new ScheduledClassworkPublisher(ddb, () => new Date(at)).handle(item); },
  });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassworkSchedule: 'on', acadClassworkAttachments: 'on' } });
    for (const level of ['log', 'debug', 'error', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client);
    classwork = new ClassworkService(ddb, noop as never, { checkSectionWrite: async () => undefined, resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true } as never, { check: async () => undefined } as never);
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

  it('publishes a scheduled item once when due; a reschedule leaves the earlier outbox item without effect', async () => {
    const first = '2099-03-01T03:15:00.000Z';
    const item = await classwork.createItem({ sectionId, schoolId, type: 'material', title: 'Week 1 notes', scheduledAt: first }, ctx);
    expect(item).toMatchObject({ status: 'scheduled', scheduledAt: first });
    const [due] = await outboxItems();
    expect(due).toMatchObject({ nextAttemptAt: first, gsi15sk: first, payload: { itemId: item.itemId, scheduledAt: first } });

    const second = '2099-03-02T03:15:00.000Z';
    await classwork.updateItem(item.itemId, schoolId, sectionId, { scheduledAt: second }, ctx);
    expect(await outboxItems()).toHaveLength(2);

    expect(await deliverAt('2099-03-01T03:20:00.000Z', due.entityKey)).toBe('delivered');
    expect((await classwork.getSectionClasswork(sectionId, schoolId, ctx)).items[0]).toMatchObject({ status: 'scheduled', scheduledAt: second });

    const later = (await outboxItems()).find((o) => o.payload.scheduledAt === second)!;
    expect(await deliverAt('2099-03-02T03:16:00.000Z', later.entityKey)).toBe('delivered');
    const published = (await classwork.getSectionClasswork(sectionId, schoolId, ctx)).items[0];
    expect(published.status).toBe('published');
    expect(published.publishedAt).toBe('2099-03-02T03:16:00.000Z');
    expect(await deliverAt('2099-03-02T03:30:00.000Z', later.entityKey)).toBe('already-done');
  });

  it('adds a file pending, completes it against the stored object, lists it signed, adds a link, removes', async () => {
    const storage = {
      uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put'),
      downloadUrl: jest.fn().mockResolvedValue('https://upload.example.test/get'),
      head: jest.fn().mockResolvedValue({ contentType: 'application/pdf', contentLength: 4096 }),
    };
    const svc = new ClassworkAttachmentsService(ddb, { checkSectionWrite: async () => undefined, resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true } as never, storage as never);
    const item = await classwork.createItem({ sectionId, schoolId, type: 'assignment', title: 'Plants' }, ctx);
    const added = await svc.add(schoolId, sectionId, item.itemId, { kind: 'file', fileName: 'Plants.pdf', fileType: 'application/pdf', fileSize: 4096 }, ctx);
    expect((await svc.list(schoolId, sectionId, item.itemId, ctx)).items).toEqual([]);
    await svc.complete(schoolId, sectionId, item.itemId, added.attachment.attachmentId, ctx);
    await svc.add(schoolId, sectionId, item.itemId, { kind: 'link', title: 'Video', url: 'https://example.test/plants' }, ctx);
    const list = await svc.list(schoolId, sectionId, item.itemId, ctx);
    expect(list.items.map((a) => [a.fileName, a.downloadUrl ?? a.fileUrl])).toEqual([['Plants.pdf', 'https://upload.example.test/get'], ['Video', 'https://example.test/plants']]);
    expect(storage.uploadUrl.mock.calls[0][1]).toMatch(new RegExp(`^tenants/${tenantId}/academics/classwork/`));
    await svc.remove(schoolId, sectionId, item.itemId, added.attachment.attachmentId, ctx);
    const after = (await classwork.getSectionClasswork(sectionId, schoolId, ctx)).items.find((i) => i.itemId === item.itemId)!;
    expect(after.attachments?.map((a) => a.fileName)).toEqual(['Video']);
  });
});
