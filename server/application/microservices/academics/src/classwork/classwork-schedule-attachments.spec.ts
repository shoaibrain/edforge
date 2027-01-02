/**
 * ACAD-8.B08 (#1252.5) — scheduled publish and attachments: the schedule
 * rules, the outbox item written with the item, the publisher's once-only
 * condition, the attachment lifecycle and the role table. The round trip
 * over DynamoDB Local is in classwork-schedule.integration.spec.ts.
 */
import { addClassworkAttachmentSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { ClassworkService } from './classwork.service';
import { ClassworkAttachmentsService } from './classwork-attachments.service';
import { ClassworkAttachmentsController } from './classwork-attachments.controller';
import { PUBLISH_SCHEDULED_CLASSWORK, ScheduledClassworkPublisher, scheduleChange } from './scheduled-publish';

const SECTION = 'aaaaaaaa-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'teacher-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const NOW = new Date('2026-11-20T08:00:00.000Z');
const LATER = '2026-11-21T03:15:00.000Z';
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

describe('scheduleChange', () => {
  it('while acadClassworkSchedule is off: scheduledAt is refused, status scheduled behaves as today', async () => {
    flags({});
    expect(await code(scheduleChange(LATER, undefined, false, ctx.tenantId, NOW))).toBe('CLASSWORK_SCHEDULE_DISABLED');
    expect(await scheduleChange(undefined, 'scheduled', false, ctx.tenantId, NOW)).toBeUndefined();
  });

  it('on: a future time schedules; past, a conflicting status and a missing time are refused; null unschedules', async () => {
    flags({ acadClassworkSchedule: 'on' });
    expect(await scheduleChange(LATER, undefined, false, ctx.tenantId, NOW)).toEqual({ status: 'scheduled', scheduledAt: LATER });
    expect(await scheduleChange('2026-11-21T08:45:00+05:45', 'scheduled', false, ctx.tenantId, NOW)).toEqual({ status: 'scheduled', scheduledAt: '2026-11-21T03:00:00.000Z' });
    expect(await code(scheduleChange('2026-11-19T00:00:00.000Z', undefined, false, ctx.tenantId, NOW))).toBe('CLASSWORK_SCHEDULE_PAST');
    expect(await code(scheduleChange(LATER, 'published', false, ctx.tenantId, NOW))).toBe('CLASSWORK_SCHEDULE_STATUS');
    expect(await code(scheduleChange(undefined, 'scheduled', false, ctx.tenantId, NOW))).toBe('CLASSWORK_SCHEDULE_REQUIRED');
    expect(await scheduleChange(undefined, 'scheduled', true, ctx.tenantId, NOW)).toBeUndefined();
    expect(await scheduleChange(null, undefined, true, ctx.tenantId, NOW)).toEqual({ status: 'draft', scheduledAt: null });
    expect(await scheduleChange(null, 'published', true, ctx.tenantId, NOW)).toEqual({ status: 'published', scheduledAt: null });
  });
});

describe('ClassworkService author', () => {
  it('keeps the poster\'s name and role on the item, and still posts when the name cannot be read', async () => {
    flags({});
    for (const [displayNameOf, kept] of [
      [jest.fn().mockResolvedValue('The Admin'), { authorName: 'The Admin', authorRole: 'TenantAdmin' }],
      [jest.fn().mockRejectedValue(new Error('down')), { authorRole: 'TenantAdmin' }],
    ] as const) {
      const db: any = { getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'table', putItem: jest.fn(), query: jest.fn().mockResolvedValue({ items: [] }), queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
      const scope = { checkSectionWrite: jest.fn(), resolveScope: jest.fn().mockResolvedValue({ type: 'school', role: 'TenantAdmin' }) };
      const events = { publishClassworkItemCreated: jest.fn().mockResolvedValue(undefined) };
      const svc = new ClassworkService(db, events as never, scope as never, { check: jest.fn() } as never, { displayNameOf } as never);
      await svc.createItem({ sectionId: SECTION, schoolId: SCHOOL, type: 'material', title: 'Notes', status: 'published' }, ctx);
      expect(db.putItem.mock.calls[0][1]).toMatchObject(kept);
      if (!('authorName' in kept)) expect(db.putItem.mock.calls[0][1]).not.toHaveProperty('authorName');
    }
  });
});

describe('ClassworkService scheduling', () => {
  function build() {
    const db: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'table',
      getItem: jest.fn().mockResolvedValue({ itemId: 'i1', version: 3, scheduledAt: LATER, status: 'scheduled' }),
      putItem: jest.fn().mockResolvedValue(undefined),
      transactWrite: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      updateItem: jest.fn().mockResolvedValue({ itemId: 'i1' }),
    };
    const events: any = { publishClassworkItemCreated: jest.fn().mockResolvedValue(undefined), publishClassworkItemUpdated: jest.fn().mockResolvedValue(undefined) };
    return { svc: new ClassworkService(db, events, { checkSectionWrite: jest.fn() } as never, { check: jest.fn() } as never), db };
  }

  it('a scheduled create writes the item and its due outbox item in one transaction', async () => {
    flags({ acadClassworkSchedule: 'on' });
    const { svc, db } = build();
    const res = await svc.createItem({ sectionId: SECTION, schoolId: SCHOOL, type: 'material', title: 'Notes', scheduledAt: '2099-01-01T00:00:00.000Z' }, ctx);
    expect(res).toMatchObject({ status: 'scheduled', scheduledAt: '2099-01-01T00:00:00.000Z' });
    const [, items] = db.transactWrite.mock.calls[0];
    expect(items[1].Put.Item).toMatchObject({ kind: PUBLISH_SCHEDULED_CLASSWORK, nextAttemptAt: '2099-01-01T00:00:00.000Z', gsi15sk: '2099-01-01T00:00:00.000Z', payload: { schoolId: SCHOOL, sectionId: SECTION } });
    expect(db.putItem).not.toHaveBeenCalled();
  });

  it('publishing or unscheduling a scheduled item removes its time; the stale outbox item then does nothing', async () => {
    flags({ acadClassworkSchedule: 'on' });
    const { svc, db } = build();
    await svc.updateItem('i1', SCHOOL, SECTION, { status: 'published' }, ctx);
    expect(db.updateItem.mock.calls[0][3]).toContain('REMOVE #scheduledAt');
    await svc.updateItem('i1', SCHOOL, SECTION, { scheduledAt: null }, ctx);
    expect(db.updateItem.mock.calls[1][4][':status']).toBe('draft');
    expect(db.updateItem.mock.calls[1][3]).toContain('REMOVE #scheduledAt');
  });
});

describe('ScheduledClassworkPublisher', () => {
  const item = { tenantId: 't', entityKey: 'OUTBOX#1', payload: { schoolId: SCHOOL, sectionId: SECTION, itemId: 'i1', scheduledAt: LATER } } as any;
  it('publishes only while still scheduled for that time; an early delivery throws so the outbox retries', async () => {
    const send = jest.fn().mockResolvedValue({});
    const ddb: any = { getSystemClient: () => ({ send }), getTableName: () => 'table' };
    expect(await new ScheduledClassworkPublisher(ddb, () => new Date('2026-11-21T03:20:00.000Z')).handle(item)).toBe('published');
    expect(send.mock.calls[0][0].params).toMatchObject({ ConditionExpression: '#status = :scheduled AND scheduledAt = :at', ExpressionAttributeValues: { ':at': LATER, ':published': 'published' } });
    send.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    expect(await new ScheduledClassworkPublisher(ddb, () => new Date('2026-11-21T03:20:00.000Z')).handle(item)).toBe('skipped');
    await expect(new ScheduledClassworkPublisher(ddb, () => NOW).handle(item)).rejects.toThrow('not due');
  });
});

describe('ClassworkAttachmentsService', () => {
  const file = { kind: 'file' as const, fileName: 'Plants.pdf', fileType: 'application/pdf' as const, fileSize: 2048 };
  function build(attachments: any[] = []) {
    const row = { itemId: 'i1', entityKey: 'CLASSWORK#k', version: 4, attachments };
    const db: any = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(row), updateItem: jest.fn().mockResolvedValue(row) };
    const storage: any = {
      uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put'),
      downloadUrl: jest.fn().mockResolvedValue('https://upload.example.test/get'),
      head: jest.fn().mockResolvedValue({ contentType: 'application/pdf', contentLength: 2048 }),
    };
    const dataScope = { checkSectionWrite: jest.fn(), resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL }), isSectionInScope: () => true };
    return { svc: new ClassworkAttachmentsService(db, dataScope as never, storage), db, storage };
  }

  it('the body is a file or an https link, nothing mixed', () => {
    expect(addClassworkAttachmentSchema.safeParse(file).success).toBe(true);
    expect(addClassworkAttachmentSchema.safeParse({ kind: 'link', title: 'Video', url: 'https://example.test/v' }).success).toBe(true);
    expect(addClassworkAttachmentSchema.safeParse({ kind: 'link', title: 'Video', url: 'http://example.test/v' }).success).toBe(false);
    expect(addClassworkAttachmentSchema.safeParse({ ...file, url: 'https://example.test' }).success).toBe(false);
    expect(addClassworkAttachmentSchema.safeParse({ ...file, fileType: 'application/x-msdownload' }).success).toBe(false);
  });

  it('writes are refused while acadClassworkAttachments is off', async () => {
    flags({});
    expect(await code(build().svc.add(SCHOOL, SECTION, 'i1', file, ctx))).toBe('CLASSWORK_ATTACHMENTS_DISABLED');
  });

  it('a file is added pending under the tenant\'s academics prefix with a signed upload, bound to the item version', async () => {
    flags({ acadClassworkAttachments: 'on' });
    const { svc, db, storage } = build();
    const res = await svc.add(SCHOOL, SECTION, 'i1', file, ctx);
    expect(res).toMatchObject({ uploadUrl: 'https://upload.example.test/put', uploadExpiresIn: 300, attachment: { kind: 'file', fileName: 'Plants.pdf' } });
    const [, , , , values, condition] = db.updateItem.mock.calls[0];
    expect(values[':a'][0]).toMatchObject({ status: 'pending', storageKey: expect.stringMatching(new RegExp(`^tenants/t/academics/classwork/${SCHOOL}/${SECTION}/i1/`)) });
    expect([values[':v'], condition]).toEqual([4, '#version = :v']);
    expect(storage.uploadUrl).toHaveBeenCalledWith('j', values[':a'][0].storageKey, 'application/pdf', 2048);
  });

  it('complete checks the stored type and size; not uploaded or a different file is refused', async () => {
    flags({ acadClassworkAttachments: 'on' });
    const pending = { attachmentId: 'a1', kind: 'file', fileName: 'Plants.pdf', fileType: 'application/pdf', fileSize: 2048, status: 'pending', storageKey: 'tenants/t/academics/x' };
    const ok = build([pending]);
    expect((await ok.svc.complete(SCHOOL, SECTION, 'i1', 'a1', ctx)).attachment.attachmentId).toBe('a1');
    expect(ok.db.updateItem.mock.calls[0][4][':a'][0].status).toBe('ready');
    const missing = build([pending]);
    missing.storage.head.mockResolvedValue(null);
    expect(await code(missing.svc.complete(SCHOOL, SECTION, 'i1', 'a1', ctx))).toBe('ATTACHMENT_NOT_UPLOADED');
    const other = build([pending]);
    other.storage.head.mockResolvedValue({ contentType: 'application/pdf', contentLength: 99 });
    expect(await code(other.svc.complete(SCHOOL, SECTION, 'i1', 'a1', ctx))).toBe('ATTACHMENT_UPLOAD_MISMATCH');
  });

  it('the list shows ready attachments only, a file with a signed download; full and unknown are refused', async () => {
    flags({ acadClassworkAttachments: 'on' });
    const { svc } = build([
      { attachmentId: 'a1', kind: 'file', fileName: 'Plants.pdf', fileType: 'application/pdf', fileSize: 2048, status: 'ready', storageKey: 'k1' },
      { attachmentId: 'a2', kind: 'file', fileName: 'Draft.pdf', fileType: 'application/pdf', fileSize: 1, status: 'pending', storageKey: 'k2' },
      { attachmentId: 'a3', kind: 'link', fileName: 'Video', fileType: 'text/uri-list', fileUrl: 'https://example.test/v', status: 'ready' },
    ]);
    const list = await svc.list(SCHOOL, SECTION, 'i1', ctx);
    expect(list.items.map((a) => [a.attachmentId, a.downloadUrl ?? a.fileUrl])).toEqual([['a1', 'https://upload.example.test/get'], ['a3', 'https://example.test/v']]);
    expect(JSON.stringify(list)).not.toContain('storageKey');
    expect(await code(svc.remove(SCHOOL, SECTION, 'i1', 'nope', ctx))).toBe('ATTACHMENT_NOT_FOUND');
    expect(await code(build(Array.from({ length: 10 }, (_, i) => ({ attachmentId: `x${i}` }))).svc.add(SCHOOL, SECTION, 'i1', file, ctx))).toBe('CLASSWORK_ATTACHMENTS_FULL');
  });
});

describe('classwork attachments role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const run = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) =>
    roleTable(createAccessHarness({ service: 'academics' }), { controller: ClassworkAttachmentsController, handler, params: { itemId: 'i1', attachmentId: 'a1' }, query: { schoolId: SCHOOL, sectionId: SECTION }, ...extra }, async () => undefined);

  it('the list needs scheduling:view; add, complete and remove scheduling:edit, as the item\'s own writes (section staff join under acadSectionStaffWrite)', async () => {
    expect(allowed(await run(ClassworkAttachmentsController.prototype.list))).toEqual(['Counselor', 'Parent', 'Principal', 'Staff', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
    const writers = ['Principal', 'TenantAdmin', 'VicePrincipal'];
    expect(allowed(await run(ClassworkAttachmentsController.prototype.add, { body: {} }))).toEqual(writers);
    expect(allowed(await run(ClassworkAttachmentsController.prototype.complete))).toEqual(writers);
    expect(allowed(await run(ClassworkAttachmentsController.prototype.remove))).toEqual(writers);
  });
});
