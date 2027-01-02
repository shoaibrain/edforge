/**
 * #1628 R4B-1 / R4B-2: `GET /academics/sections/summary` with `teacher=me`
 * (the classrooms the caller teaches on the date) and `include=classwork`
 * (each classroom's classwork health in the same request).
 */
import { BadRequestException } from '@nestjs/common';
import { SectionsSummaryService, classworkHealth } from './sections-summary.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const DATE = '2026-12-04';

const sections = [
  { entityType: 'SECTION', courseId: 'c1', sectionId: 'math', isActive: true, academicYearId: 'y1', staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] },
  { entityType: 'SECTION', courseId: 'c1', sectionId: 'sci', isActive: true, academicYearId: 'y1', termId: 'term-2', staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }, { staffId: 'me', classroomPosition: 'AssistantTeacher' }] },
  {
    entityType: 'SECTION', courseId: 'c1', sectionId: 'art', isActive: true, academicYearId: 'y1',
    staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }],
    staffHistory: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord', beginDate: '2026-09-01', endDate: '2026-12-03' }],
  },
  { entityType: 'SECTION', courseId: 'c1', sectionId: 'eng', isActive: true, academicYearId: 'y1', staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }] },
];

const classwork = [
  { entityType: 'CLASSWORK', sectionId: 'math', type: 'assignment', status: 'published', dueDate: '2026-12-06', publishedAt: '2026-12-01T05:00:00Z', createdAt: '2026-11-30' },
  { entityType: 'CLASSWORK', sectionId: 'math', type: 'quiz', status: 'scheduled', dueDate: '2026-12-10', createdAt: '2026-12-01' },
  { entityType: 'CLASSWORK', sectionId: 'math', type: 'material', status: 'draft', dueDate: '2026-12-05', createdAt: '2026-12-02' },
  { entityType: 'CLASSWORK', sectionId: 'math', type: 'assignment', status: 'published', publishedAt: '2026-12-03T05:00:00Z', createdAt: '2026-12-03' },
  { entityType: 'CLASSWORK', sectionId: 'sci', type: 'assignment', status: 'published', dueDate: '2026-08-01', publishedAt: '2026-07-20T00:00:00Z', createdAt: '2026-07-20' },
];
const topics = [{ sectionId: 'math' }, { sectionId: 'math' }, { sectionId: 'sci' }];

function make(opts: { staffId?: string; classworkFails?: boolean; periods?: any[] } = {}) {
  const queryGSI = jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => {
    if (sk === 'SECTION#') return { items: sections, hasMore: false };
    if (sk === 'CLASSWORK#') {
      if (opts.classworkFails) throw new Error('throttled');
      return { items: classwork, hasMore: false };
    }
    if (sk === 'CLASSWORK_TOPIC#') return { items: topics, hasMore: false };
    return { items: [], hasMore: false };
  });
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isSectionInScope: () => true, isStudentInScope: () => true };
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: opts.staffId, failed: false }),
    getGradingPeriods: jest.fn().mockResolvedValue(opts.periods ?? [
      { termId: 'term-1', name: 'T1', startDate: '2026-11-01', endDate: '2027-01-31' },
      { termId: 'term-2', name: 'T2', startDate: '2026-04-01', endDate: '2026-06-30' },
    ]),
  };
  const calendar = { range: jest.fn().mockResolvedValue({ days: [{ date: DATE, isInstructionalDay: true }] }) };
  const svc = new SectionsSummaryService({ getClient: jest.fn().mockResolvedValue({}), queryGSI } as any, dataScope as any, identity as any, calendar as any, {} as any);
  return { svc, queryGSI, identity };
}

describe('sections summary teacher=me (R4B-1)', () => {
  it('returns the classrooms the caller is on that day, with their role', async () => {
    const { svc } = make({ staffId: 'me' });
    const out = await svc.summary({ schoolId: 's', date: DATE, teacher: 'me' }, ctx);
    expect(out.items.map((i) => [i.sectionId, i.teachingRole])).toEqual([['math', 'primary'], ['sci', 'co']]);
  });

  it('a teacher removed yesterday still had the class the day before', async () => {
    const { svc } = make({ staffId: 'me' });
    const out = await svc.summary({ schoolId: 's', date: '2026-12-03', teacher: 'me' }, ctx);
    expect(out.items.map((i) => i.sectionId)).toEqual(['math', 'sci', 'art']);
  });

  it('a caller with no staff record teaches nothing', async () => {
    const { svc } = make({});
    const out = await svc.summary({ schoolId: 's', date: DATE, teacher: 'me' }, ctx);
    expect(out.items).toEqual([]);
  });

  it('without teacher=me, no teachingRole and no staff lookup', async () => {
    const { svc, identity } = make({ staffId: 'me' });
    const out = await svc.summary({ schoolId: 's', date: DATE }, ctx);
    expect(out.items).toHaveLength(4);
    expect(out.items[0]).not.toHaveProperty('teachingRole');
    expect(identity.getOwnStaffId).not.toHaveBeenCalled();
  });

  it('refuses another teacher value', async () => {
    const { svc } = make({ staffId: 'me' });
    await expect(svc.summary({ schoolId: 's', date: DATE, teacher: 'someone' as never }, ctx)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('sections summary include=classwork (R4B-2)', () => {
  it('adds each classroom\'s classwork health from two school-wide reads', async () => {
    const { svc, queryGSI } = make({ staffId: 'me' });
    const out = await svc.summary({ schoolId: 's', date: DATE, include: 'classwork' }, ctx);
    const byId = Object.fromEntries(out.items.map((i) => [i.sectionId, i.classwork]));
    expect(byId.math).toEqual({
      byStatus: { published: 2, scheduled: 1, draft: 1 },
      byType: { assignment: 2, quiz: 1, material: 1 },
      dueNext7Days: 2,
      topicsCount: 2,
      lastPublishedAt: '2026-12-03T05:00:00Z',
      hasAnyThisTerm: true,
    });
    expect(byId.sci).toMatchObject({ topicsCount: 1, hasAnyThisTerm: false });
    expect(byId.eng).toEqual({ byStatus: {}, byType: {}, dueNext7Days: 0, topicsCount: 0, lastPublishedAt: null, hasAnyThisTerm: false });
    expect(queryGSI.mock.calls.filter((c) => String(c[3]).startsWith('CLASSWORK')).length).toBe(2);
  });

  it('hasAnyThisTerm is null when no term resolves', async () => {
    const { svc } = make({ periods: [] });
    const out = await svc.summary({ schoolId: 's', date: DATE, include: 'classwork' }, ctx);
    expect(out.items.every((i) => i.classwork!.hasAnyThisTerm === null)).toBe(true);
  });

  it('a failed classwork read gives null blocks, never zeros', async () => {
    const { svc } = make({ classworkFails: true });
    const out = await svc.summary({ schoolId: 's', date: DATE, include: 'classwork' }, ctx);
    expect(out.items.every((i) => i.classwork === null)).toBe(true);
  });

  it('without include, no classwork key and no classwork read', async () => {
    const { svc, queryGSI } = make({});
    const out = await svc.summary({ schoolId: 's', date: DATE }, ctx);
    expect(out.items[0]).not.toHaveProperty('classwork');
    expect(queryGSI.mock.calls.some((c) => String(c[3]).startsWith('CLASSWORK'))).toBe(false);
  });

  it('classworkHealth counts only scheduled or published items due within seven days', () => {
    const items: any[] = [
      { status: 'published', type: 'quiz', dueDate: '2026-12-04' },
      { status: 'published', type: 'quiz', dueDate: '2026-12-10' },
      { status: 'published', type: 'quiz', dueDate: '2026-12-11' },
      { status: 'draft', type: 'quiz', dueDate: '2026-12-05' },
    ];
    expect(classworkHealth(items, 0, DATE, undefined).dueNext7Days).toBe(2);
  });
});
