/**
 * A teacher's classroom stops opening its students' records 30 days after its
 * school year ends. The marks and attendance of that classroom stay.
 */
import { DataScopeService } from './data-scope.service';
import { filterByWorkScope } from './work-scope';

const SCHOOL = 'school-1';
const context = { tenantId: 't', userId: 'u', role: 'StandardUser', jwtToken: 'j' } as never;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function scopeFor(endedDaysAgo: number, years?: () => Promise<unknown[]>) {
  const sections = [
    { entityType: 'SECTION', sectionId: 'now', academicYearId: 'this', primaryTeacherId: 'staff', isActive: true },
    { entityType: 'SECTION', sectionId: 'then', academicYearId: 'last', primaryTeacherId: 'staff', isActive: true },
  ];
  const rows: Record<string, unknown[]> = { 'SECTION#': sections, 'SEC_ENROLL#now#': [{ studentId: 'new' }], 'SEC_ENROLL#then#': [{ studentId: 'old' }] };
  const ddb = { getClient: jest.fn(async () => ({})), queryGSI: jest.fn(async (...a: unknown[]) => ({ items: rows[a[3] as string] ?? [], hasMore: false })) };
  const identity = {
    getUserRole: jest.fn(async () => ({ role: 'Teacher', staffId: 'staff' })),
    getTenantTimezone: jest.fn(async () => 'UTC'),
    getCurrentAcademicYear: jest.fn(async () => ({ yearId: 'this', endDate: day(200) })),
    getAcademicYears: jest.fn(years ?? (async () => [{ yearId: 'this', endDate: day(200) }, { yearId: 'last', endDate: day(-endedDaysAgo) }])),
  };
  const service = new DataScopeService(identity as never, ddb as never);
  return { service, identity, resolve: () => service.resolveScope('u', SCHOOL, context) };
}

describe("a teacher's classroom of an ended school year", () => {
  it('still opens its students on the 30th day after the year ends', async () => {
    expect((await scopeFor(30).resolve()).studentIds).toEqual(['new', 'old']);
  });

  it('opens none of them from the 31st, and keeps the classroom for its own work', async () => {
    const { service, resolve } = scopeFor(31);
    const scope = await resolve();
    expect(scope.studentIds).toEqual(['new']);
    expect(service.isStudentInScope(scope, 'old')).toBe(false);
    expect(scope.sectionIds).toEqual(['now', 'then']);
    expect(scope.pastRosters).toEqual([{ sectionId: 'then', studentIds: ['old'] }]);
  });

  it('keeps the marks and attendance of that classroom and what the teacher recorded, nothing else of the student', async () => {
    const { service, resolve } = scopeFor(31);
    const rows = [
      { id: 'class-work', studentId: 'old', sectionId: 'then' },
      { id: 'own-entry', studentId: 'old', recordedBy: 'u' },
      { id: 'own-mark', studentId: 'old', createdBy: 'u' },
      { id: 'another-class', studentId: 'old', sectionId: 'elsewhere' },
      { id: 'school-day', studentId: 'old', recordedBy: 'someone' },
      { id: 'current', studentId: 'new' },
    ];
    expect(filterByWorkScope(service, await resolve(), rows, 'u').map((r) => r.id)).toEqual(['class-work', 'own-entry', 'own-mark', 'current']);
  });

  it('closes a year still marked current once its 30 days are over', async () => {
    const rolled = scopeFor(31);
    rolled.identity.getCurrentAcademicYear.mockResolvedValue({ yearId: 'last', endDate: day(-31) });
    expect((await rolled.resolve()).studentIds).toEqual(['new']);
  });

  it('refuses rather than opens when the school years cannot be read', async () => {
    const { resolve } = scopeFor(31, async () => { throw new Error('identity down'); });
    await expect(resolve()).rejects.toMatchObject({ status: 503 });
  });
});
