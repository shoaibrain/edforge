import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, TENANT } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { StudentsService } from './students.service';
import { StudentWriteSchoolGuard } from './student-write-school.guard';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const YEAR = 'year-now';
const ON = JSON.stringify({ academics: { acadDuplicateDismiss: 'on' } });

const student = (n: number, over: Record<string, unknown> = {}) => ({
  tenantId: TENANT, entityKey: `STUDENT#${id(n)}`, entityType: 'STUDENT', studentId: id(n), primarySchoolId: SCHOOL,
  firstName: 'Priya', lastName: 'Adhikari', dateOfBirth: '2015-02-03', currentGradeLevel: '8', status: 'active', ...over,
});

function build(opts: { role?: string; scope?: string; students?: any[] } = {}) {
  const rows = new Map<string, any>((opts.students ?? [student(1), student(2), student(3, { primarySchoolId: 'other-school' })])
    .map((s) => [s.entityKey, s]));
  const audits: any[] = [];
  const gsi: Record<string, any[]> = {
    'STUDENT#': [...rows.values()].filter((s) => s.primarySchoolId === SCHOOL),
    'SECTION#': [{ sectionId: 'sec-b', sectionNumber: 'B', courseId: 'c', academicYearId: YEAR }],
    'SEC_ENROLL#': [{ sectionId: 'sec-b', studentId: id(1) }],
    [`ENROLLMENT#${YEAR}#`]: [{ studentId: id(1), gradeLevel: '8' }],
  };
  const ddb: any = {
    getClient: async () => ({}),
    getTableName: () => 'academics',
    getItem: async (_c: unknown, _t: string, key: string) => rows.get(key) ?? null,
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix)), hasMore: false })),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, prefix: string) => ({ items: gsi[prefix] ?? [], hasMore: false })),
    transactWrite: async (_c: unknown, items: any[]) => {
      for (const { Put } of items) {
        if (Put.Item.entityType === 'STUDENT_DUPLICATE_DISMISSAL') rows.set(Put.Item.entityKey, Put.Item);
        else audits.push(Put.Item);
      }
    },
  };
  const dataScope: any = {
    resolveScope: async () => ({ type: opts.scope ?? 'school', role: opts.role ?? 'Principal', schoolId: SCHOOL }),
    isSectionInScope: () => true,
  };
  const identity: any = { getAcademicYears: async () => [{ yearId: YEAR, isCurrent: true }] };
  const svc = new (StudentsService as any)(ddb, {}, identity, {}, dataScope, {}, {}, {}, {}, new AcademicAuditService(ddb)) as StudentsService;
  return { svc, ddb, rows, audits };
}

const ctx = { tenantId: TENANT, userId: 'u', jwtToken: 'j', role: 'TenantUser' } as any;
const dismiss = (a = 1, b = 2) => ({ schoolId: SCHOOL, studentIds: [id(a), id(b)] });
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => `${e.status} ${e.response?.code}`);

describe('dismissing a duplicate candidate', () => {
  const previous = process.env.CORE_FLAGS_JSON;
  beforeEach(() => { process.env.CORE_FLAGS_JSON = ON; });
  afterAll(() => {
    if (previous === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = previous;
  });

  it.each([[1, 2], [2, 1]])('hides the pair named as %i then %i', async (a, b) => {
    const { svc, rows, audits } = build();
    expect((await svc.findDuplicateCandidates(SCHOOL, ctx)).total).toBe(1);
    const res = await svc.dismissDuplicate(dismiss(a, b), ctx);
    expect(res).toEqual({ schoolId: SCHOOL, studentIds: [id(1), id(2)], dismissedAt: expect.any(String) });
    expect(await svc.findDuplicateCandidates(SCHOOL, ctx)).toMatchObject({ items: [], total: 0 });
    expect(rows.get(`STUDENT_DUPLICATE_DISMISSAL#${SCHOOL}#${id(1)}|${id(2)}`)).toMatchObject({ createdBy: 'u', createdAt: res.dismissedAt });
    expect(audits).toEqual([expect.objectContaining({ action: 'STUDENT_DUPLICATE_DISMISSED' })]);
  });

  it('a second dismissal, in either order, writes nothing and answers with the first', async () => {
    const { svc, audits } = build();
    const first = await svc.dismissDuplicate(dismiss(), ctx);
    expect(await svc.dismissDuplicate(dismiss(2, 1), ctx)).toEqual(first);
    expect(audits).toHaveLength(1);
  });

  it('leaves the other pairs of a group of three', async () => {
    const { svc } = build({ students: [student(1), student(2), student(3)] });
    await svc.dismissDuplicate(dismiss(), ctx);
    const [group] = (await svc.findDuplicateCandidates(SCHOOL, ctx)).items;
    expect(group.pairs.map((p) => p.studentIds)).toEqual([[id(1), id(3)], [id(2), id(3)]]);
  });

  it.each(['TenantAdmin', 'Principal', 'VicePrincipal'])('%s may dismiss', async (role) => {
    expect(await code(build({ role }).svc.dismissDuplicate(dismiss(), ctx))).toBe('ok');
  });

  it.each([['Teacher', 'section'], ['Accountant', 'school'], ['Staff', 'school']])('%s is refused', async (role, scope) => {
    const { svc, audits } = build({ role, scope });
    await expect(svc.dismissDuplicate(dismiss(), ctx)).rejects.toBeInstanceOf(ForbiddenException);
    expect(audits).toHaveLength(0);
  });

  it('refuses a student of another school, and an unknown one', async () => {
    const { svc, audits } = build();
    expect(await code(svc.dismissDuplicate(dismiss(1, 3), ctx))).toBe('403 STUDENT_OTHER_SCHOOL');
    await expect(svc.dismissDuplicate(dismiss(1, 9), ctx)).rejects.toBeInstanceOf(NotFoundException);
    expect(audits).toHaveLength(0);
  });

  it('flag off: the write is 404 and the read neither filters nor adds the section', async () => {
    const { svc, ddb } = build();
    await svc.dismissDuplicate(dismiss(), ctx);
    process.env.CORE_FLAGS_JSON = '{}';
    expect(await code(svc.dismissDuplicate(dismiss(), ctx))).toBe('404 DUPLICATE_DISMISS_DISABLED');
    ddb.query.mockClear();
    const res = await svc.findDuplicateCandidates(SCHOOL, ctx);
    expect(res.total).toBe(1);
    expect(res.items[0].students[0]).not.toHaveProperty('sectionName');
    expect(res.items[0].students[0]).not.toHaveProperty('gradeLevel');
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('each candidate carries this year\'s section and grade, left out when unknown', async () => {
    const [group] = (await build().svc.findDuplicateCandidates(SCHOOL, ctx)).items;
    expect(group.students[0]).toMatchObject({ studentId: id(1), sectionName: 'B', gradeLevel: '8' });
    expect(group.students[1]).not.toHaveProperty('sectionName');
    expect(group.students[1]).not.toHaveProperty('gradeLevel');
  });

  it('the route needs students:edit, and a body naming one student twice is 400', async () => {
    const guards = new Map([[StudentWriteSchoolGuard, () => new StudentWriteSchoolGuard(build().ddb)]]);
    const out = await roleTable(createAccessHarness({ service: 'academics', guards }), {
      controller: StudentsController, handler: StudentsController.prototype.dismissDuplicate, body: dismiss(),
    }, async () => undefined);
    expect(out.Teacher).toBe(403);
    expect(PERSONAS.filter((p) => out[p] === 'allow')).toEqual(expect.arrayContaining(['TenantAdmin', 'Principal', 'VicePrincipal']));
    const c = new (StudentsController as never as new (...a: unknown[]) => StudentsController)({}, {}, {}, {}, {}, {}, {}, {});
    await expect(c.dismissDuplicate(dismiss(1, 1), { userId: 'u', tenantId: TENANT } as never, { headers: {} } as never))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});
