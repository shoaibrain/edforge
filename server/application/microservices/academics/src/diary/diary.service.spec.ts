import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DiaryService, type DiaryEntryEntity } from './diary.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const SECTION = '66666666-6666-4666-8666-666666666666';
const OTHER_SECTION = '77777777-7777-4777-8777-777777777777';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const teacherScope: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION], studentIds: [CHILD], role: 'Teacher' };
const principalScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const accountantScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Accountant' };
const guardianScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Parent' };

function entry(over: Partial<DiaryEntryEntity> = {}): DiaryEntryEntity {
  return {
    tenantId: TENANT, entityKey: `DIARY#${SCHOOL}#${SECTION}#2026-12-17`, entityType: 'DIARY_ENTRY',
    schoolId: SCHOOL, sectionId: SECTION, date: '2026-12-17', note: 'Read chapter 4', isActive: true,
    createdAt: '2026-12-17T03:00:00.000Z', createdBy: 'teacher-1', updatedAt: '2026-12-17T03:00:00.000Z', updatedBy: 'teacher-1', version: 1,
    ...over,
  };
}

function setup(scope: DataScope, opts: { existing?: DiaryEntryEntity; listed?: DiaryEntryEntity[]; enrolled?: boolean } = {}) {
  const send = jest.fn().mockResolvedValue({ Items: opts.listed ?? [] });
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key === `SECTION#${SCHOOL}#${SECTION}` || key === `SECTION#${SCHOOL}#${OTHER_SECTION}`) return { sectionId: key.split('#')[2], entityType: 'SECTION', isActive: true };
      if (key.startsWith('DIARY#')) return opts.existing && opts.existing.entityKey === key ? opts.existing : undefined;
      if (key.includes(CHILD) && key.includes(SECTION)) return opts.enrolled ? { isActive: true } : undefined;
      return undefined;
    }),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: jest.fn().mockImplementation((s: DataScope, id: string) => s.type === 'school' || (s.sectionIds ?? []).includes(id)),
  };
  const identityClient = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'), displayNameOf: jest.fn().mockResolvedValue('The Writer') };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const service = new DiaryService(dynamoDb as never, dataScope as never, identityClient as never, audit as never);
  return { service, audit, send };
}

describe('DiaryService (#1779)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadDiary: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const note = { note: 'Read chapter 4', homework: 'Exercise 4.1' };

  it('is 404 while the flag is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    await expect(setup(teacherScope).service.save(SCHOOL, SECTION, '2026-12-17', note, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'DIARY_DISABLED' } });
  });

  it('keeps the writer\'s name and role on a new note', async () => {
    const { service, audit } = setup(teacherScope);
    await service.save(SCHOOL, SECTION, '2026-12-17', note, ctx('User', 'teacher-1'));
    expect(audit.commit.mock.calls[0][2][0].Put.Item).toMatchObject({ authorName: 'The Writer', authorRole: 'Teacher' });
  });

  it('lets a teacher of the classroom write the day\'s note once, keyed by classroom and date, audited', async () => {
    const { service, audit } = setup(teacherScope);
    const out = await service.save(SCHOOL, SECTION, '2026-12-17', note, ctx('Teacher', 'teacher-1'));
    expect(out).toMatchObject({ sectionId: SECTION, date: '2026-12-17', note: 'Read chapter 4', homework: 'Exercise 4.1', version: 1 });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)', Item: { entityKey: `DIARY#${SCHOOL}#${SECTION}#2026-12-17` } });
    expect(events[0].action).toBe('DIARY_NOTE_SAVED');
  });

  it('needs the version read to change an existing note, and refuses a stale one', async () => {
    const { service, audit } = setup(teacherScope, { existing: entry() });
    await expect(service.save(SCHOOL, SECTION, '2026-12-17', note, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'DIARY_ENTRY_EXISTS' } });
    await expect(service.save(SCHOOL, SECTION, '2026-12-17', { ...note, version: 3 }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'DIARY_ENTRY_CHANGED' } });
    const out = await service.save(SCHOOL, SECTION, '2026-12-17', { ...note, version: 1 }, ctx('Teacher'));
    expect(out.version).toBe(2);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.ConditionExpression).toBe('#version = :was');
    expect(events[0].before).toEqual({ note: 'Read chapter 4', homework: null });
  });

  it('refuses a teacher of another classroom, a non-leader school role, and a guardian', async () => {
    await expect(setup(teacherScope).service.save(SCHOOL, OTHER_SECTION, '2026-12-17', note, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(setup(accountantScope).service.save(SCHOOL, SECTION, '2026-12-17', note, ctx('Accountant'))).rejects.toMatchObject({ response: { code: 'DIARY_WRITE_NOT_ALLOWED' } });
    await expect(setup(guardianScope).service.save(SCHOOL, SECTION, '2026-12-17', note, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'DIARY_WRITE_NOT_ALLOWED' } });
    await expect(setup(principalScope).service.save(SCHOOL, OTHER_SECTION, '2026-12-17', note, ctx('Principal'))).resolves.toMatchObject({ version: 1 });
  });

  it('refuses a date more than a week back or ahead of the school\'s today', async () => {
    const { service } = setup(teacherScope);
    await expect(service.save(SCHOOL, SECTION, '2026-12-09', note, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'DIARY_DATE_OUT_OF_RANGE' } });
    await expect(service.save(SCHOOL, SECTION, '2026-12-25', note, ctx('Teacher'))).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.save(SCHOOL, SECTION, '2026-12-10', note, ctx('Teacher'))).resolves.toBeDefined();
  });

  it('lets a guardian read their child\'s classroom diary for a date range, and no other classroom', async () => {
    const listed = [entry({ date: '2026-12-17', entityKey: `DIARY#${SCHOOL}#${SECTION}#2026-12-17` }), entry({ date: '2026-12-16', entityKey: `DIARY#${SCHOOL}#${SECTION}#2026-12-16` })];
    const { service, send } = setup(guardianScope, { listed, enrolled: true });
    const out = await service.list(SECTION, { schoolId: SCHOOL, from: '2026-12-15', to: '2026-12-17' }, ctx('Parent'));
    expect(out.items.map((i) => i.date)).toEqual(['2026-12-16', '2026-12-17']);
    expect(send.mock.calls[0][0].params.ExpressionAttributeValues).toMatchObject({ ':from': `DIARY#${SCHOOL}#${SECTION}#2026-12-15`, ':to': `DIARY#${SCHOOL}#${SECTION}#2026-12-17` });
    await expect(setup(guardianScope).service.list(SECTION, { schoolId: SCHOOL, from: '2026-12-15', to: '2026-12-17' }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
  });

  it('refuses a read range over 31 days', async () => {
    await expect(setup(principalScope).service.list(SECTION, { schoolId: SCHOOL, from: '2026-11-01', to: '2026-12-17' }, ctx('Principal')))
      .rejects.toMatchObject({ response: { code: 'DIARY_RANGE_TOO_LONG' } });
  });

  it('removes a note as a soft delete conditioned on the version read', async () => {
    const { service, audit } = setup(teacherScope, { existing: entry() });
    await service.remove(SCHOOL, SECTION, '2026-12-17', ctx('Teacher'));
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Update.ConditionExpression).toBe('#version = :was AND isActive = :on');
    expect(events[0].action).toBe('DIARY_NOTE_REMOVED');
    await expect(setup(teacherScope).service.remove(SCHOOL, SECTION, '2026-12-17', ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'DIARY_ENTRY_NOT_FOUND' } });
  });

  it('answers 409 when the write loses a race', async () => {
    const { service, audit } = setup(teacherScope);
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }));
    await expect(service.save(SCHOOL, SECTION, '2026-12-17', note, ctx('Teacher'))).rejects.toBeInstanceOf(ConflictException);
  });
});
