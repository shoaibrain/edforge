/**
 * #1612 — `GET /academics/students?include=classSection`: the class section
 * letter for the year, for finance's student accounts and payments.
 */
import { StudentsService } from './students.service';
import { classSectionOf } from './class-section';

const T = '11111111-1111-1111-1111-111111111111';
const S = '22222222-2222-2222-2222-222222222222';
const Y = '33333333-3333-3333-3333-333333333333';
const OLD = '44444444-4444-4444-4444-444444444444';

const ctx = (role = 'TenantUser', tenantId = T) => ({ tenantId, userId: 'u-1', jwtToken: 'jwt', role }) as never;
const student = (id: string) => ({ studentId: id, tenantId: T, schoolId: S, entityType: 'STUDENT', firstName: id, lastName: 'X', currentGradeLevel: '8', status: 'active', guardians: [], version: 1 });
const section = (sectionId: string, sectionNumber: string, over: Record<string, unknown> = {}) => ({ entityType: 'SECTION', sectionId, sectionNumber, courseId: `c-${sectionId}`, schoolId: S, academicYearId: Y, isActive: true, ...over });
const roster = (studentId: string, sectionId: string) => ({ entityType: 'SEC_ENROLL', studentId, sectionId, schoolId: S, isActive: true });

function harness(opts: { sections?: unknown[]; rosters?: unknown[]; scope?: unknown; permissions?: Record<string, boolean>; years?: unknown } = {}) {
  const queryGSI = jest.fn(async (_c: unknown, index: string, _pk: string, sk: string, _op: string, filter?: string, values?: Record<string, unknown>) => {
    if (index === 'GSI1' && sk === 'STUDENT#') return { items: ['s1', 's2', 's3', 's4'].map(student), hasMore: false };
    if (index === 'GSI1' && sk === 'SECTION#') {
      let items = (opts.sections ?? []) as Array<Record<string, unknown>>;
      if (filter?.includes(':year')) items = items.filter((s) => s.academicYearId === values?.[':year']);
      return { items, hasMore: false };
    }
    if (index === 'GSI1' && sk === 'SEC_ENROLL#') return { items: opts.rosters ?? [], hasMore: false };
    return { items: [], hasMore: false };
  });
  const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI, getItem: jest.fn().mockResolvedValue(null) };
  const scope = opts.scope ?? { type: 'school', schoolId: S, role: 'Principal' };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    resolveLinkedScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (sc: { type: string; sectionIds?: string[] }, id: string) => sc.type === 'school' || Boolean(sc.sectionIds?.includes(id)),
    filterByStudentScope: (sc: { type: string; studentIds?: string[] }, items: Array<{ studentId: string }>) => (sc.type === 'school' ? items : items.filter((i) => sc.studentIds?.includes(i.studentId))),
  };
  const identity = {
    checkPermission: jest.fn(async (_u: string, resource: string, action: string) => ({ allowed: opts.permissions ? opts.permissions[`${resource}:${action}`] ?? false : true })),
    getAcademicYears: jest.fn().mockResolvedValue(opts.years ?? [{ yearId: OLD, isCurrent: false }, { yearId: Y, isCurrent: true }]),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    getSchool: jest.fn().mockResolvedValue({ enabledGradeLevels: [] }),
  };
  const svc = new (StudentsService as any)(ddb, {}, identity, {}, dataScope, {}, {}, {}, {}) as StudentsService;
  return { svc, queryGSI, identity };
}

const SECTIONS = [
  section('m-a', 'A'), section('s-a', 'a'), section('e-b', 'B'),
  section('m-b', 'B'), section('reg-c', 'C', { keepsDailyRegister: true }), section('x-a', 'A'),
  section('t-a', 'A'), section('t-b', 'B'),
  section('old-z', 'Z', { academicYearId: OLD }),
];
const ROSTERS = [
  roster('s1', 'm-a'), roster('s1', 's-a'), roster('s1', 'e-b'), roster('s1', 'old-z'),
  roster('s2', 'm-b'), roster('s2', 'reg-c'), roster('s2', 'x-a'),
  roster('s3', 't-a'), roster('s3', 't-b'),
];

describe('classSectionOf', () => {
  it('takes the register classroom, else the most shared letter; a tie or no letter gives none', () => {
    expect(classSectionOf([{ sectionId: '1', sectionNumber: 'A', courseId: 'c' }, { sectionId: '2', sectionNumber: ' a ', courseId: 'c' }, { sectionId: '3', sectionNumber: 'B', courseId: 'c' }])).toBe('A');
    expect(classSectionOf([{ sectionId: '1', sectionNumber: 'A', courseId: 'c' }, { sectionId: '2', sectionNumber: 'C', courseId: 'c', keepsDailyRegister: true }])).toBe('C');
    expect(classSectionOf([{ sectionId: '1', sectionNumber: 'A', courseId: 'c' }, { sectionId: '2', sectionNumber: 'B', courseId: 'c' }])).toBeUndefined();
    expect(classSectionOf([{ sectionId: '1', sectionNumber: 'A' }])).toBeUndefined();
    expect(classSectionOf([{ sectionId: '1', sectionNumber: '  ', courseId: 'c' }])).toBeUndefined();
    expect(classSectionOf([])).toBeUndefined();
  });
});

describe('GET /academics/students?include=classSection', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentClassSection: 'on' } }); };

  it('flag off: 404 STUDENT_CLASS_SECTION_DISABLED before any read', async () => {
    const { svc, queryGSI } = harness({ sections: SECTIONS, rosters: ROSTERS });
    await expect(svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection'] }))
      .rejects.toMatchObject({ status: 404, response: { code: 'STUDENT_CLASS_SECTION_DISABLED' } });
    expect(queryGSI).not.toHaveBeenCalled();
  });

  it('per-tenant override turns it on for that tenant only', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadStudentClassSection@tenant:${T}`]: 'on' } });
    const { svc } = harness({ sections: SECTIONS, rosters: ROSTERS });
    await expect(svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection'] })).resolves.toBeDefined();
    const other = harness({ sections: SECTIONS, rosters: ROSTERS });
    await expect(other.svc.listStudents(S, ctx('TenantUser', '99999999-9999-9999-9999-999999999999'), 50, undefined, {}, { include: ['classSection'] }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('school scope: the current year\'s letter per student, and nothing else is added', async () => {
    on();
    const { svc, queryGSI } = harness({ sections: SECTIONS, rosters: ROSTERS });
    const res = await svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection'] });
    const by = Object.fromEntries(res.items.map((i) => [i.studentId, i.classSection]));
    expect(by).toEqual({ s1: 'A', s2: 'C', s3: undefined, s4: undefined });
    for (const item of res.items) {
      expect(item).not.toHaveProperty('sections');
      if (!item.classSection) expect(item).not.toHaveProperty('classSection');
    }
    const sectionRead = queryGSI.mock.calls.find((c) => c[3] === 'SECTION#');
    expect(sectionRead?.[6]).toMatchObject({ ':year': Y });
  });

  it('a named year wins over the current year', async () => {
    on();
    const { svc, identity } = harness({ sections: SECTIONS, rosters: ROSTERS });
    const res = await svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection'], academicYearId: OLD });
    expect(res.items.find((i) => i.studentId === 's1')?.classSection).toBe('Z');
    expect(identity.getAcademicYears).not.toHaveBeenCalled();
  });

  it('no current year: the field is left out, the list still answers', async () => {
    on();
    const { svc } = harness({ sections: SECTIONS, rosters: ROSTERS, years: [] });
    const res = await svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection'] });
    expect(res.items.every((i) => i.classSection === undefined)).toBe(true);
  });

  it('needs only students:view: no scheduling:view check (accountants)', async () => {
    on();
    const { svc, identity } = harness({ sections: SECTIONS, rosters: ROSTERS, permissions: { 'students:view': true } });
    const res = await svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection'] });
    expect(res.items.find((i) => i.studentId === 's1')?.classSection).toBe('A');
    expect(identity.checkPermission).not.toHaveBeenCalledWith(expect.anything(), 'scheduling', 'view', expect.anything(), expect.anything());
  });

  it('include=sections still needs scheduling:view', async () => {
    on();
    const { svc } = harness({ sections: SECTIONS, rosters: ROSTERS, permissions: { 'students:view': true } });
    await expect(svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection', 'sections'] })).rejects.toMatchObject({ status: 403 });
  });

  it('section scope: only the caller\'s students, letters from the caller\'s classrooms only', async () => {
    on();
    const scope = { type: 'section', schoolId: S, role: 'Teacher', sectionIds: ['m-b', 'x-a'], studentIds: ['s2'] };
    const { svc } = harness({ sections: SECTIONS, rosters: ROSTERS, scope });
    const res = await svc.listStudents(S, ctx(), 50, undefined, {}, { include: ['classSection'] });
    expect(res.items.map((i) => i.studentId)).toEqual(['s2']);
    expect(res.items[0].classSection).toBeUndefined();
  });
});
