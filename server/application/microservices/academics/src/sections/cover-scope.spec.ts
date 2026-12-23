/** #2392 — a substitute's classroom scope includes the classroom they cover, that day only, while `acadCoverOffers` is on. */
import { DataScopeService } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';
import { CoverKeys } from './cover-offer.entity';

const SCHOOL = 'school-1';
const ctx = { userId: 'user-1', tenantId: 'tenant-1', email: '', role: 'User', jwtToken: 't' } as RequestContext;

function make(links: Record<string, unknown[]>) {
  const identityClient = {
    getUserRole: jest.fn().mockResolvedValue({ role: 'Teacher', staffId: 'sub' }),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  };
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({
      items: sk === 'SECTION#'
        ? [
          { entityType: 'SECTION', sectionId: 'own', staff: [{ staffId: 'sub', classroomPosition: 'TeacherOfRecord' }] },
          { entityType: 'SECTION', sectionId: 'covered', staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }] },
          { entityType: 'SECTION', sectionId: 'other', staff: [{ staffId: 'y', classroomPosition: 'TeacherOfRecord' }] },
        ]
        : [{ studentId: `stu-${sk}` }],
      hasMore: false,
    })),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: links[prefix] ?? [], hasMore: false })),
  };
  return { service: new DataScopeService(identityClient as never, dynamo as never), dynamo };
}

describe('substitute scope from cover links (#2392)', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-23T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] }));
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });
  const links = { [CoverKeys.linkPrefix(SCHOOL, '2026-12-23', 'sub')]: [{ entityType: 'COVER_LINK', staffId: 'sub', sectionId: 'covered', classPeriodId: 'p1' }] };

  it('on: today\'s covered classroom joins the teacher\'s own', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: 'on' } });
    const scope = await make(links).service.resolveScope('user-1', SCHOOL, ctx);
    expect(scope.sectionIds).toEqual(['own', 'covered']);
    expect(scope.studentIds).toEqual(expect.arrayContaining(['stu-SEC_ENROLL#covered#']));
  });

  it('on: a link for another day gives nothing', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: 'on' } });
    const yesterday = { [CoverKeys.linkPrefix(SCHOOL, '2026-12-22', 'sub')]: links[CoverKeys.linkPrefix(SCHOOL, '2026-12-23', 'sub')] };
    expect((await make(yesterday).service.resolveScope('user-1', SCHOOL, ctx)).sectionIds).toEqual(['own']);
  });

  it('off: links are not read', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: {} });
    const { service, dynamo } = make(links);
    expect((await service.resolveScope('user-1', SCHOOL, ctx)).sectionIds).toEqual(['own']);
    expect(dynamo.query).not.toHaveBeenCalled();
  });

  it('on: a failed link read keeps the teacher\'s own classrooms', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: 'on' } });
    const { service, dynamo } = make(links);
    dynamo.query.mockRejectedValueOnce(new Error('throttled'));
    expect((await service.resolveScope('user-1', SCHOOL, ctx)).sectionIds).toEqual(['own']);
  });
});
