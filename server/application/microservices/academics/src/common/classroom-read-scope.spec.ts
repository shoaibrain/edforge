/**
 * W1C-1.1: the classroom roster and classwork reads follow the caller's
 * scope, one persona at a time. Scopes are the shapes DataScopeService
 * resolves; its real isSectionInScope decides. The DynamoDB Local round trip
 * is test/integration/classroom-read-scope.integration.spec.ts.
 */
import { DataScope, DataScopeService } from './services/data-scope.service';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { ClassworkService } from '../classwork/classwork.service';
import { sectionEnrollmentKey } from './entities/section-enrollment.entity';
import type { RequestContext } from './entities/base.entity';

const SCHOOL = 'school-1';
const [OWN, OTHER] = ['section-own', 'section-other'];
const [CHILD, STRANGER] = ['student-child', 'student-stranger'];
const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt', role: 'User' } as RequestContext;

const personas: Record<string, DataScope> = {
  Teacher: { type: 'section', schoolId: SCHOOL, sectionIds: [OWN], studentIds: [CHILD], role: 'Teacher' },
  Parent: { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Parent' },
  Student: { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Student' },
  Principal: { type: 'school', schoolId: SCHOOL, role: 'Principal' },
};

const enrollments: Record<string, { isActive: boolean }> = {
  [sectionEnrollmentKey(SCHOOL, OWN, CHILD)]: { isActive: true },
  [sectionEnrollmentKey(SCHOOL, OTHER, STRANGER)]: { isActive: true },
};

function harness(scope: DataScope) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
      key.startsWith('SECTION#') ? { sectionId: key.split('#')[2], courseName: 'Science', sectionNumber: 'A', isActive: true } : enrollments[key] ?? null),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const dataScope = new DataScopeService({} as never, db as never);
  jest.spyOn(dataScope, 'resolveScope').mockResolvedValue(scope);
  return {
    db,
    roster: new SectionEnrollmentService(db as never, {} as never, dataScope, {} as never, {} as never),
    classwork: new ClassworkService(db as never, {} as never, dataScope, {} as never),
  };
}

const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.status === 403 ? e.response?.code : `error:${e.message}`);

describe('GET /academics/sections/:id/students follows the caller\'s scope (W1C-1.1)', () => {
  it.each([
    ['Teacher', OWN, 'ok'], ['Teacher', OTHER, 'SECTION_OUT_OF_SCOPE'],
    ['Parent', OWN, 'SECTION_OUT_OF_SCOPE'], ['Parent', OTHER, 'SECTION_OUT_OF_SCOPE'],
    ['Student', OWN, 'SECTION_OUT_OF_SCOPE'], ['Student', OTHER, 'SECTION_OUT_OF_SCOPE'],
    ['Principal', OWN, 'ok'], ['Principal', OTHER, 'ok'],
  ])('%s reading %s → %s', async (persona, sectionId, expected) => {
    expect(await outcome(harness(personas[persona]).roster.getSectionRoster(sectionId, SCHOOL, ctx))).toBe(expected);
  });

  it('a refusal reads nothing from the classroom', async () => {
    const { roster, db } = harness(personas.Teacher);
    await outcome(roster.getSectionRoster(OTHER, SCHOOL, ctx));
    expect(db.getItem).not.toHaveBeenCalled();
    expect(db.queryGSI).not.toHaveBeenCalled();
  });
});

describe('GET /academics/classwork follows the caller\'s scope (W1C-1.1)', () => {
  it.each([
    ['Teacher', OWN, 'ok'], ['Teacher', OTHER, 'SECTION_OUT_OF_SCOPE'],
    ['Parent', OWN, 'ok'], ['Parent', OTHER, 'SECTION_OUT_OF_SCOPE'],
    ['Student', OWN, 'ok'], ['Student', OTHER, 'SECTION_OUT_OF_SCOPE'],
    ['Principal', OWN, 'ok'], ['Principal', OTHER, 'ok'],
  ])('%s reading %s → %s', async (persona, sectionId, expected) => {
    expect(await outcome(harness(personas[persona]).classwork.getSectionClasswork(sectionId, SCHOOL, ctx))).toBe(expected);
  });

  it('a dropped enrollment no longer opens the classroom to the parent', async () => {
    const { classwork, db } = harness(personas.Parent);
    db.getItem.mockResolvedValue({ isActive: false });
    expect(await outcome(classwork.getSectionClasswork(OWN, SCHOOL, ctx))).toBe('SECTION_OUT_OF_SCOPE');
  });

  it('a parent with no linked children is refused', async () => {
    const { classwork } = harness({ ...personas.Parent, studentIds: [] });
    expect(await outcome(classwork.getSectionClasswork(OWN, SCHOOL, ctx))).toBe('SECTION_OUT_OF_SCOPE');
  });

  it('a refusal reads no classwork', async () => {
    const { classwork, db } = harness(personas.Teacher);
    await outcome(classwork.getSectionClasswork(OTHER, SCHOOL, ctx));
    expect(db.queryGSI).not.toHaveBeenCalled();
  });
});
