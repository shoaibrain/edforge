import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ScoreSharesService } from './score-shares.service';

const T = '11111111-1111-1111-1111-111111111111';
const assignment = (id: string, over: Record<string, unknown> = {}) => ({
  assignmentId: id, assignmentName: `Quiz ${id}`, assignmentType: 'quiz', earnedPoints: 18, possiblePoints: 20, comment: 'private remark', ...over,
});
const grade = (over: Record<string, unknown> = {}) => ({
  studentId: 's1', schoolId: 'school', sectionId: 'sec', courseId: 'c1', courseName: 'Math', termId: 't1', isFinal: false,
  assignments: [assignment('a1', { dueDate: '2026-02-01' }), assignment('a2', { dueDate: '2026-02-08' }), assignment('a3')],
  ...over,
});

function build(scope: any, grades = [grade()]) {
  const rows = new Map<string, any>();
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('SECTION#') ? { sectionId: 'sec' } : rows.get(key) ?? null)),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix)), hasMore: false })),
    queryGSI: jest.fn().mockResolvedValue({ items: grades, hasMore: false }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => rows.get(k.entityKey)).filter(Boolean)),
  };
  const audit: any = {
    commit: jest.fn(async (_c: unknown, _ctx: unknown, items: any[]) => {
      for (const item of items) {
        if (item.Put) rows.set(item.Put.Item.entityKey, item.Put.Item);
        if (item.Delete) rows.delete(item.Delete.Key.entityKey);
      }
    }),
  };
  const dataScope: any = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: jest.fn((s: any, id: string) => s.type === 'school' || !!s.sectionIds?.includes(id)),
    checkStudentInScope: jest.fn(async (s: any, id: string) => s.type === 'school' || !!s.studentIds?.includes(id)),
  };
  const service = new ScoreSharesService(ddb, dataScope, audit);
  return { service, audit, ddb, ctx: { tenantId: T, userId: 'u', jwtToken: 'j', role: 'TenantUser' } as any };
}

const teacher = { type: 'section', role: 'Teacher', sectionIds: ['sec'], studentIds: ['s1'] };

describe('score sharing (acadScoreSharing)', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadScoreSharing: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('off: every call answers 404 and reads nothing', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const b = build(teacher);
    await expect(b.service.setShared('sec', 'a1', 'school', true, b.ctx)).rejects.toThrow(NotFoundException);
    await expect(b.service.listForSection('sec', 'school', b.ctx)).rejects.toThrow(NotFoundException);
    await expect(b.service.listForStudent('s1', 'school', 'y', b.ctx)).rejects.toThrow(NotFoundException);
    expect(b.ddb.getClient).not.toHaveBeenCalled();
  });

  it('a student sees only shared assignments, newest first, without comments; unsharing hides it again', async () => {
    const b = build(teacher);
    await b.service.setShared('sec', 'a1', 'school', true, b.ctx);
    await b.service.setShared('sec', 'a2', 'school', true, b.ctx);
    const own = { ...b.ctx, userId: 'pupil' };
    b.service['dataScope'].resolveScope = jest.fn().mockResolvedValue({ type: 'student', role: 'Student', studentIds: ['s1'] });
    const { items } = await b.service.listForStudent('s1', 'school', 'y', own);
    expect(items.map((i) => i.assignmentId)).toEqual(['a2', 'a1']);
    expect(items[0]).toMatchObject({ name: 'Quiz a2', earnedPoints: 18, possiblePoints: 20, courseName: 'Math', date: '2026-02-08' });
    expect(JSON.stringify(items)).not.toContain('private remark');
    b.service['dataScope'].resolveScope = jest.fn().mockResolvedValue(teacher);
    await b.service.setShared('sec', 'a2', 'school', false, b.ctx);
    expect((await b.service.listForStudent('s1', 'school', 'y', b.ctx)).items.map((i) => i.assignmentId)).toEqual(['a1']);
  });

  it('another student\'s scores are not found', async () => {
    const b = build({ type: 'student', role: 'Parent', studentIds: ['other'] });
    await expect(b.service.listForStudent('s1', 'school', 'y', b.ctx)).rejects.toThrow(NotFoundException);
    expect(b.ddb.queryGSI).not.toHaveBeenCalled();
  });

  it('a row of another school is left out', async () => {
    const b = build(teacher, [grade({ schoolId: 'elsewhere' })]);
    await b.service.setShared('sec', 'a1', 'school', true, b.ctx);
    expect((await b.service.listForStudent('s1', 'school', 'y', b.ctx)).items).toEqual([]);
  });

  it.each([
    ['a student', { type: 'student', role: 'Student', studentIds: ['s1'], sectionIds: ['sec'] }],
    ['a teacher of another classroom', { type: 'section', role: 'Teacher', sectionIds: ['other'] }],
  ])('%s cannot share or list a classroom\'s shares', async (_who, scope) => {
    const b = build(scope);
    await expect(b.service.setShared('sec', 'a1', 'school', true, b.ctx)).rejects.toThrow(ForbiddenException);
    await expect(b.service.listForSection('sec', 'school', b.ctx)).rejects.toThrow(ForbiddenException);
    expect(b.audit.commit).not.toHaveBeenCalled();
  });

  it('sharing twice keeps the first date and writes once, with an audit event', async () => {
    const b = build(teacher);
    const first = await b.service.setShared('sec', 'a1', 'school', true, b.ctx);
    const again = await b.service.setShared('sec', 'a1', 'school', true, b.ctx);
    expect(again).toEqual(first);
    expect(b.audit.commit).toHaveBeenCalledTimes(1);
    expect(b.audit.commit.mock.calls[0][3]).toEqual([{ schoolId: 'school', action: 'SCORE_SHARED', target: { type: 'ScoreShare', id: 'sec#a1' } }]);
    expect((await b.service.listForSection('sec', 'school', b.ctx)).items).toEqual(first.items);
  });
});
