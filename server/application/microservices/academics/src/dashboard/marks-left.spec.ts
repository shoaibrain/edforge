/**
 * #1612 — marks left per classroom: GET /academics/dashboard/overview?include=marksLeft.
 */
import { Logger } from '@nestjs/common';
import { DashboardService } from './dashboard.service';
import { MarksLeftService, computeMarksLeft } from './marks-left.service';

const T = 'tenant-1';
const S = 'school-1';
const AY = 'ay-1';
const PK = `tenant#${T}#school#${S}`;
const SCOPE = `TENANT#${T}#SCHOOL#${S}`;

const exam = (id: string, over: Record<string, unknown> = {}) => ({ examId: id, examName: `Exam ${id}`, status: 'in_progress', academicYearId: AY, gradeLevels: ['7'], isActive: true, ...over });
const section = (id: string, courseId: string, over: Record<string, unknown> = {}) => ({
  entityType: 'SECTION', sectionId: id, sectionName: `7 ${id}`, courseId, courseName: `Course ${courseId}`, gradeLevel: '7',
  primaryTeacherId: `teacher-${id}`, academicYearId: AY, isActive: true, ...over,
});
const roster = (sectionId: string, studentId: string, isActive = true) => ({ sectionId, studentId, isActive });
const enrollment = (studentId: string, gradeLevel = '7', status = 'active') => ({ studentId, gradeLevel, status, isActive: true });
const score = (examCourseId: string, studentId: string, over: Record<string, unknown> = {}) => ({ examCourseId, studentId, isActive: true, ...over });

/** Routes queryGSI by (index, pk, skPrefix) to fixed rows; records every read. */
function fakeDdb(rows: Record<string, unknown[]>) {
  const reads: string[] = [];
  return {
    reads,
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'table',
    queryGSI: jest.fn(async (_c: unknown, index: string, pk: string, sk: string) => {
      reads.push(`${index}|${pk}|${sk}`);
      return { items: rows[`${index}|${pk}|${sk}`] ?? [], hasMore: false };
    }),
  };
}

function schoolRows(over: Record<string, unknown[]> = {}) {
  return {
    [`GSI1|${PK}|exam#`]: [exam('e1'), exam('e-draft', { status: 'draft' }), exam('e-pub', { status: 'published' }), exam('e-old', { academicYearId: 'ay-0' }), exam('e-del', { isActive: false })],
    'GSI2|exam#e1|course#': [{ examCourseId: 'p-math', courseId: 'math' }, { examCourseId: 'p-sci', courseId: 'sci' }, { examCourseId: 'p-gone', courseId: 'eng', isActive: false }],
    [`GSI1|${PK}|exam-score#e1#`]: [score('p-math', 's1'), score('p-math', 's2', { notTaking: true }), score('p-math', 's3', { isActive: false }), score('p-sci', 's4')],
    [`GSI1|${SCOPE}|SECTION#`]: [section('A', 'math'), section('B', 'math'), section('C', 'sci'), section('D', 'eng'), section('X', 'math', { isActive: false }), section('Y', 'math', { academicYearId: 'ay-0' })],
    [`GSI1|${SCOPE}|ENROLLMENT#${AY}#`]: [enrollment('s1'), enrollment('s2'), enrollment('s3'), enrollment('s4'), enrollment('s5', '8'), enrollment('s6', '7', 'withdrawn')],
    [`GSI1|${SCOPE}|SEC_ENROLL#`]: [roster('A', 's1'), roster('A', 's2'), roster('A', 's3'), roster('B', 's4'), roster('B', 's5'), roster('B', 's6'), roster('B', 's9', false), roster('C', 's4'), roster('D', 's1'), roster('X', 's1')],
    ...over,
  };
}

const ctx = { tenantId: T, userId: 'u', jwtToken: 'j', role: 'TenantUser' } as never;

describe('computeMarksLeft', () => {
  it('counts each roster student in the exam grades once per paper; not-taking counts as entered', () => {
    const out = computeMarksLeft({
      exams: [{ examId: 'e1', examName: 'Term 1', status: 'closed', gradeLevels: [] }],
      papersByExam: new Map([['e1', [{ examCourseId: 'p1', courseId: 'math' }]]]),
      scoresByExam: new Map([['e1', [{ examCourseId: 'p1', studentId: 'a' }, { examCourseId: 'p1', studentId: 'z' }]]]),
      sections: [{ sectionId: 'A', courseId: 'math' }],
      rosters: new Map([['A', ['a', 'b', 'c']]]),
      gradeOf: new Map([['a', '1'], ['b', '1']]),
    });
    expect(out).toEqual({
      examIds: ['e1'],
      total: 1,
      sections: [{ examId: 'e1', examName: 'Term 1', examStatus: 'closed', examCourseId: 'p1', sectionId: 'A', courseId: 'math', expected: 2, entered: 1, marksLeft: 1 }],
    });
  });
});

describe('MarksLeftService', () => {
  it('school scope: open exams of the year only, live classrooms of the year, active rosters and enrollments in the exam grades', async () => {
    const ddb = fakeDdb(schoolRows());
    const out = await new MarksLeftService(ddb as never).marksLeft({} as never, ctx, S, AY, { type: 'school', schoolId: S } as never);
    expect(out.examIds).toEqual(['e1']);
    expect(out.sections.map((r) => [r.sectionId, r.examCourseId, r.expected, r.entered, r.marksLeft])).toEqual([
      ['A', 'p-math', 3, 2, 1],
      ['B', 'p-math', 1, 0, 1],
      ['C', 'p-sci', 1, 1, 0],
    ]);
    expect(out.total).toBe(2);
    expect(out.sections[0]).toMatchObject({ sectionName: '7 A', courseName: 'Course math', gradeLevel: '7', primaryTeacherId: 'teacher-A', examName: 'Exam e1' });
    expect(ddb.reads).not.toContain('GSI2|exam#e-draft|course#');
    expect(ddb.reads).not.toContain('GSI2|exam#e-pub|course#');
  });

  it('Teacher scope: only the classrooms in scope, with the scope\'s own rosters; the school roster is not read', async () => {
    const ddb = fakeDdb(schoolRows());
    const scope = { type: 'section', schoolId: S, sectionIds: ['B'], studentIds: ['s4', 's1'], sections: [{ sectionId: 'B', courseId: 'math', studentIds: ['s4', 's1'] }] };
    const out = await new MarksLeftService(ddb as never).marksLeft({} as never, ctx, S, AY, scope as never);
    expect(out.sections.map((r) => [r.sectionId, r.expected, r.entered])).toEqual([['B', 2, 1]]);
    expect(ddb.reads).not.toContain(`GSI1|${SCOPE}|SEC_ENROLL#`);
  });

  it('a Teacher with no classrooms gets no rows', async () => {
    const ddb = fakeDdb(schoolRows());
    const out = await new MarksLeftService(ddb as never).marksLeft({} as never, ctx, S, AY, { type: 'section', schoolId: S, sectionIds: [], studentIds: [] } as never);
    expect(out).toEqual({ examIds: ['e1'], total: 0, sections: [] });
  });

  it('no open exam: no further reads', async () => {
    const ddb = fakeDdb(schoolRows({ [`GSI1|${PK}|exam#`]: [exam('e-pub', { status: 'published' })] }));
    const out = await new MarksLeftService(ddb as never).marksLeft({} as never, ctx, S, AY, { type: 'school', schoolId: S } as never);
    expect(out).toEqual({ examIds: [], total: 0, sections: [] });
    expect(ddb.reads).toEqual([`GSI1|${PK}|exam#`]);
  });

  it('reads only the caller tenant and school partitions', async () => {
    const ddb = fakeDdb(schoolRows());
    await new MarksLeftService(ddb as never).marksLeft({} as never, ctx, S, AY, { type: 'school', schoolId: S } as never);
    for (const r of ddb.reads) {
      const pk = r.split('|')[1];
      expect(pk.startsWith('exam#') || pk.includes(T) && pk.toLowerCase().includes(S)).toBe(true);
    }
  });
});

describe('GET /academics/dashboard/overview?include=marksLeft', () => {
  beforeEach(() => { for (const l of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.CORE_FLAGS_JSON; });

  let n = 0;
  function make(opts: { allowed?: (resource: string) => boolean; marksLeft?: jest.Mock } = {}) {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'table', queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
    const dataScope = {
      resolveScope: jest.fn().mockResolvedValue({ type: 'section', schoolId: S, sectionIds: [] }),
      isSectionInScope: () => true,
    };
    const identity = {
      checkPermission: jest.fn(async (_u: string, resource: string) => ({ allowed: (opts.allowed ?? (() => true))(resource) })),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    };
    const marks = { marksLeft: opts.marksLeft ?? jest.fn().mockResolvedValue({ examIds: ['e1'], total: 4, sections: [] }) };
    const svc = new DashboardService(ddb as never, dataScope as never, identity as never, undefined, marks as never);
    const caller = { tenantId: T, userId: `user-${++n}`, jwtToken: 'j', role: 'TenantUser' } as never;
    return { svc, identity, marks, dataScope, caller };
  }
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassroomMarksLeft: 'on' } }); };

  it('flag off: 404 CLASSROOM_MARKS_LEFT_DISABLED before any read', async () => {
    const { svc, marks, identity, caller } = make();
    await expect(svc.getOverview(S, AY, '2026-12-17', caller, new Set(['marksLeft']))).rejects.toMatchObject({ status: 404, response: { code: 'CLASSROOM_MARKS_LEFT_DISABLED' } });
    expect(marks.marksLeft).not.toHaveBeenCalled();
    expect(identity.checkPermission).not.toHaveBeenCalled();
  });

  it('per-tenant override turns it on for that tenant only', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadClassroomMarksLeft@tenant:${T}`]: 'on' } });
    const { svc, caller } = make();
    await expect(svc.getOverview(S, AY, '2026-12-17', caller, new Set(['marksLeft']))).resolves.toMatchObject({ marksLeft: { total: 4 } });
    const other = make();
    await expect(other.svc.getOverview(S, AY, '2026-12-17', { tenantId: 'tenant-2', userId: 'x', jwtToken: 'j', role: 'TenantUser' } as never, new Set(['marksLeft'])))
      .rejects.toMatchObject({ status: 404 });
  });

  it('needs exams:view at the requested school, not attendance:view', async () => {
    on();
    const denied = make({ allowed: (r) => r !== 'exams' });
    await expect(denied.svc.getOverview(S, AY, '2026-12-17', denied.caller, new Set(['marksLeft']))).rejects.toMatchObject({ status: 403 });
    expect(denied.identity.checkPermission).toHaveBeenCalledWith(expect.any(String), 'exams', 'view', S, expect.anything());
    expect(denied.marks.marksLeft).not.toHaveBeenCalled();

    const allowed = make({ allowed: (r) => r === 'exams' });
    await expect(allowed.svc.getOverview(S, AY, '2026-12-17', allowed.caller, new Set(['marksLeft']))).resolves.toMatchObject({ marksLeft: { total: 4 } });
    expect(allowed.identity.checkPermission).not.toHaveBeenCalledWith(expect.any(String), 'attendance', 'view', expect.anything(), expect.anything());
  });

  it('passes the caller\'s own scope for the requested school', async () => {
    on();
    const { svc, marks, dataScope, caller } = make();
    await svc.getOverview(S, AY, '2026-12-17', caller, new Set(['marksLeft']));
    expect(dataScope.resolveScope).toHaveBeenCalledWith(expect.stringMatching(/^user-/), S, caller);
    expect(marks.marksLeft).toHaveBeenCalledWith({}, caller, S, AY, { type: 'section', schoolId: S, sectionIds: [] });
  });

  it('a failed read leaves marksLeft out instead of failing the overview', async () => {
    on();
    const { svc, caller } = make({ marksLeft: jest.fn().mockRejectedValue(new Error('boom')) });
    const out = await svc.getOverview(S, AY, '2026-12-17', caller, new Set(['marksLeft']));
    expect(out).not.toHaveProperty('marksLeft');
    expect(out.schoolId).toBe(S);
  });

  it('without the include: no flag check, no marks read', async () => {
    const { svc, marks, caller } = make();
    const out = await svc.getOverview(S, AY, '2026-12-17', caller, new Set());
    expect(out).not.toHaveProperty('marksLeft');
    expect(marks.marksLeft).not.toHaveBeenCalled();
  });
});
