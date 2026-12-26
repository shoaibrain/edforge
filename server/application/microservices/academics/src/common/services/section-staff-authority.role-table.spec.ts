/**
 * ACAD-4.B01 (#1252.1, ADR-05): staff on a classroom write its classwork,
 * marks and section attendance without the scheduling or grade-creation
 * permission. Real PermissionGuard, controllers, services and DataScopeService
 * over identity's real role rows (access harness) and an in-memory academics
 * table. Role defaults are unchanged; only the grant is new.
 */
import { createAccessHarness, roleTable, routesOf, SCHOOL, TENANT, type Persona } from '../../../../../test/access-harness';
import { SECTION_STAFF_WRITE_KEY } from '../decorators/section-staff-write.decorator';
import { ClassworkAttachmentsController } from '../../classwork/classwork-attachments.controller';
import { PermissionGuard } from '../guards/permission.guard';
import { SectionStaffAuthorityService } from './section-staff-authority.service';
import { DataScopeService } from './data-scope.service';
import { ClassworkController } from '../../classwork/classwork.controller';
import { DiaryController } from '../../diary/diary.controller';
import { LessonLogController } from '../../lesson-log/lesson-log.controller';
import { ClassworkService } from '../../classwork/classwork.service';
import { GradesController } from '../../grades/grades.controller';
import { GradesService } from '../../grades/grades.service';
import { SectionAttendanceController } from '../../section-attendance/section-attendance.controller';
import { SectionAttendanceService } from '../../section-attendance/section-attendance.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../entities/base.entity';
import { sectionEnrollmentKey } from '../entities/section-enrollment.entity';

const OWN = '22222222-0000-4000-8000-000000000001';
const LEGACY = '22222222-0000-4000-8000-000000000002';
const ENDED = '22222222-0000-4000-8000-000000000003';
const UPCOMING = '22222222-0000-4000-8000-000000000004';
const OTHER = '22222222-0000-4000-8000-000000000005';
const COURSE = '33333333-0000-4000-8000-000000000001';
const ITEM = '44444444-0000-4000-8000-000000000001';
const STUDENT = 'student-1';
/** Enrolled only in OTHER, the classroom next door. */
const NEIGHBOUR = 'student-2';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** Staff ids per persona. Non-staff and inactive personas carry the teacher's id, so only their role refuses them. */
const STAFF_ID: Partial<Record<string, string>> = {
  'persona-teacher': 'staff-teacher',
  'persona-viceprincipal': 'staff-vp',
  'persona-staff': 'staff-support',
  'persona-counselor': 'staff-counselor',
  'persona-parent': 'staff-teacher',
  'persona-student': 'staff-teacher',
  'persona-norole': 'staff-teacher',
  'persona-inactiverole': 'staff-teacher',
  'persona-expiredrole': 'staff-teacher',
  'persona-otherschoolrole': 'staff-teacher',
};

type Row = Record<string, any>;

function section(sectionId: string, fields: Row): Row {
  return {
    tenantId: TENANT, entityKey: `SECTION#${SCHOOL}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId: SCHOOL,
    courseId: COURSE, courseName: 'Maths', isActive: true, coTeacherIds: [],
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SECTION#${COURSE}#${sectionId}`, ...fields,
  };
}

class AcademicsTable {
  rows: Row[] = [
    section(OWN, {
      primaryTeacherId: 'staff-teacher', coTeacherIds: ['staff-vp', 'staff-support'],
      staff: [
        { staffId: 'staff-teacher', classroomPosition: 'TeacherOfRecord', beginDate: day(-30) },
        { staffId: 'staff-vp', classroomPosition: 'AssistantTeacher' },
        { staffId: 'staff-support', classroomPosition: 'SupportTeacher' },
      ],
    }),
    section(LEGACY, { primaryTeacherId: 'staff-teacher', coTeacherIds: ['staff-vp'] }),
    section(ENDED, {
      primaryTeacherId: 'staff-other', staff: [{ staffId: 'staff-other', classroomPosition: 'TeacherOfRecord', beginDate: day(0) }],
      staffHistory: [{ staffId: 'staff-teacher', classroomPosition: 'TeacherOfRecord', endDate: day(-1) }],
    }),
    section(UPCOMING, {
      primaryTeacherId: 'staff-teacher', staff: [{ staffId: 'staff-teacher', classroomPosition: 'TeacherOfRecord', beginDate: day(1) }],
    }),
    section(OTHER, { primaryTeacherId: 'staff-other', staff: [{ staffId: 'staff-other', classroomPosition: 'TeacherOfRecord' }] }),
    ...[OWN, LEGACY, OTHER].map((sectionId) => ({
      tenantId: TENANT, entityKey: `SEC_ENROLL#${sectionId}#${STUDENT}`, studentId: STUDENT, sectionId, isActive: true,
      gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SEC_ENROLL#${sectionId}#${STUDENT}`,
    })),
    ...[STUDENT, NEIGHBOUR].map((studentId) => ({ tenantId: TENANT, entityKey: EntityKeyBuilder.student(studentId), studentId, primarySchoolId: SCHOOL })),
    ...[[OWN, STUDENT], [LEGACY, STUDENT], [OTHER, STUDENT], [OTHER, NEIGHBOUR]].map(([sectionId, studentId]) => ({
      tenantId: TENANT, entityKey: sectionEnrollmentKey(SCHOOL, sectionId, studentId), studentId, sectionId, schoolId: SCHOOL, isActive: true,
    })),
    ...[OWN, OTHER].map((sectionId) => ({
      tenantId: TENANT, entityKey: `CLASSWORK#${SCHOOL}#${sectionId}#${ITEM}`, itemId: ITEM, sectionId, schoolId: SCHOOL,
      title: 'Old', type: 'assignment', status: 'draft', version: 1,
    })),
  ];
  writes = 0;
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    return this.rows.find((r) => r.tenantId === tenantId && r.entityKey === entityKey) ?? null;
  }
  async query() { return { items: [], hasMore: false }; }
  async queryGSI(_c: unknown, _i: string, pk: string, sk: string, _op: string, _f: string, values: Row = {}) {
    const items = this.rows.filter((r) => r.gsi1pk === pk && String(r.gsi1sk).startsWith(sk)
      && (values[':teacherId'] === undefined || r.primaryTeacherId === values[':teacherId'] || r.coTeacherIds?.includes(values[':teacherId']))
      && (values[':isActive'] === undefined || r.isActive === values[':isActive']));
    return { items, hasMore: false };
  }
  async batchGetItems(_c: unknown, keys: Array<{ tenantId: string; entityKey: string }>) {
    return keys.map((k) => this.rows.find((r) => r.tenantId === k.tenantId && r.entityKey === k.entityKey)).filter(Boolean);
  }
  async putItem() { this.writes++; }
  async updateItem(_c: unknown, tenantId: string, entityKey: string) {
    this.writes++;
    return (await this.getItem(_c, tenantId, entityKey)) ?? {};
  }
  async transactWrite() { this.writes++; }
}

const noop = new Proxy({}, { get: () => async () => undefined });

function build(flags: Record<string, string>) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: flags });
  const table = new AcademicsTable();
  const h = createAccessHarness({
    service: 'academics',
    guards: new Map([[PermissionGuard, (reflector, identity) => new PermissionGuard(reflector, identity, new SectionStaffAuthorityService(identity, table as never))]]),
  });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({ staffId: STAFF_ID[userId as string], failed: false }));
  const dataScope = new DataScopeService(h.identityClient, table as never);
  const audit = { put: () => table.putItem(), update: () => table.updateItem({}, '', '') };
  return {
    h,
    table,
    classwork: new ClassworkController(new ClassworkService(table as never, noop as never, dataScope, { check: async () => undefined } as never)),
    grades: new GradesController(new GradesService(table as never, noop as never, { getDefaultPolicyEntity: async () => null } as never, dataScope, audit as never)),
    attendance: new SectionAttendanceController(new SectionAttendanceService(table as never, noop as never, h.identityClient, dataScope, noop as never, {} as never)),
  };
}

type Routes = ReturnType<typeof build>;
const createItem = (sectionId: string) => ({ sectionId, schoolId: SCHOOL, type: 'assignment', title: 'Fractions', status: 'draft' });
const bulkMarks = (sectionId: string, courseId = COURSE, studentId = STUDENT) => ({
  schoolId: SCHOOL, sectionId, courseId, courseName: 'Maths', termId: 'term-1', academicYearId: 'year-1', teacherId: 'staff-teacher',
  assignment: { assignmentId: ITEM, assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10 },
  grades: [{ studentId, earnedPoints: 7 }],
});
const oneMark = (sectionId: string, studentId = STUDENT) => ({
  schoolId: SCHOOL, sectionId, courseId: COURSE, courseName: 'Maths', termId: 'term-1', academicYearId: 'year-1', teacherId: 'staff-teacher', studentId,
  assignment: { assignmentId: ITEM, assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 7 },
});
const bulkAttendance = (sectionId: string) => ({ date: day(0), schoolId: SCHOOL, sectionId, records: [{ studentId: STUDENT, status: 'present' }] });

const ROUTES = {
  'classwork create (scheduling:create)': (r: Routes, sectionId: string) => [
    { controller: ClassworkController, handler: ClassworkController.prototype.createItem, body: createItem(sectionId) },
    (t: any, req: any) => r.classwork.createItem(createItem(sectionId) as never, t, req),
  ] as const,
  'classwork edit (scheduling:edit)': (r: Routes, sectionId: string) => [
    { controller: ClassworkController, handler: ClassworkController.prototype.updateItem, params: { itemId: ITEM }, query: { schoolId: SCHOOL, sectionId } },
    (t: any, req: any) => r.classwork.updateItem(ITEM, SCHOOL, sectionId, { title: 'New' } as never, t, req),
  ] as const,
  'bulk marks (grades:create)': (r: Routes, sectionId: string) => [
    { controller: GradesController, handler: GradesController.prototype.recordBulkGrades, body: bulkMarks(sectionId) },
    (t: any, req: any) => r.grades.recordBulkGrades(bulkMarks(sectionId) as never, t, req),
  ] as const,
  'record a mark (grades:create)': (r: Routes, sectionId: string) => [
    { controller: GradesController, handler: GradesController.prototype.recordGrade, body: oneMark(sectionId) },
    (t: any, req: any) => r.grades.recordGrade(oneMark(sectionId) as never, t, req),
  ] as const,
  'bulk section attendance (attendance:create)': (r: Routes, sectionId: string) => [
    { controller: SectionAttendanceController, handler: SectionAttendanceController.prototype.recordBulkSectionAttendance, body: bulkAttendance(sectionId) },
    (t: any, req: any) => r.attendance.recordBulkSectionAttendance(bulkAttendance(sectionId) as never, t, req),
  ] as const,
};
type RouteName = keyof typeof ROUTES;

async function table(flags: Record<string, string>, route: RouteName, sectionId = OWN) {
  const r = build(flags);
  const [spec, invoke] = ROUTES[route](r, sectionId);
  return roleTable(r.h, spec as never, invoke as never);
}

async function one(flags: Record<string, string>, persona: Persona, route: RouteName, sectionId: string, body?: Row) {
  const r = build(flags);
  const [spec, invoke] = ROUTES[route](r, sectionId);
  return r.h.call(await r.h.persona(persona), { ...spec, ...(body && { body }) } as never, invoke as never);
}

const refusedAllBut = (allowed: Persona[]): Record<Persona, 'allow' | number> => Object.fromEntries(
  (['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse',
    'Parent', 'Student', 'NoRole', 'InactiveRole', 'ExpiredRole', 'OtherSchoolRole'] as Persona[])
    .map((p) => [p, allowed.includes(p) ? 'allow' : 403]),
) as Record<Persona, 'allow' | number>;

/** Today's role defaults on these routes (flag off). */
const OFF: Record<RouteName, Persona[]> = {
  'classwork create (scheduling:create)': ['TenantAdmin', 'Principal'],
  'classwork edit (scheduling:edit)': ['TenantAdmin', 'Principal', 'VicePrincipal'],
  'bulk marks (grades:create)': ['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher'],
  'record a mark (grades:create)': ['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher'],
  'bulk section attendance (attendance:create)': ['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher'],
};
/**
 * On a classroom they do not teach. A Teacher holds `grades:create` by role
 * (#1476), but the teacher data scope keeps their marks inside their own
 * classrooms.
 */
const ELSEWHERE: Partial<Record<RouteName, Persona[]>> = {
  'bulk marks (grades:create)': ['TenantAdmin', 'Principal', 'VicePrincipal'],
  'record a mark (grades:create)': ['TenantAdmin', 'Principal', 'VicePrincipal'],
};
/** Staff on the classroom today: the teacher of record, an assistant (VicePrincipal) and a support teacher (Staff role). */
const ON_STAFF: Persona[] = ['Teacher', 'VicePrincipal', 'Staff'];

afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe('section-staff write authority (ACAD-4.B01)', () => {
  describe.each(Object.keys(ROUTES) as RouteName[])('%s', (route) => {
    it('off: role permissions only (today)', async () => {
      expect(await table({}, route)).toEqual(refusedAllBut(OFF[route]));
    });

    it('enforce: staff on the classroom today are granted; nobody else changes', async () => {
      expect(await table({ acadSectionStaffWrite: 'enforce' }, route)).toEqual(refusedAllBut([...new Set([...OFF[route], ...ON_STAFF])]));
    });

    it('enforce: a classroom the caller does not staff grants nothing', async () => {
      expect(await table({ acadSectionStaffWrite: 'enforce' }, route, OTHER)).toEqual(refusedAllBut(ELSEWHERE[route] ?? OFF[route]));
    });
  });

  it('warn: counts the would-be grant and still refuses', async () => {
    const lines: string[] = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(((line: string) => { lines.push(line); return true; }) as never);
    expect(await one({ acadSectionStaffWrite: 'warn' }, 'Teacher', 'classwork create (scheduling:create)', OWN)).toEqual({ allowed: false, status: 403 });
    expect(lines.some((l) => l.includes('"AcadSectionStaffWrite":1') && l.includes('"Mode":"warn"'))).toBe(true);
  });

  it('enforce: after a cached refusal the grant is still decided per classroom', async () => {
    const r = build({ acadSectionStaffWrite: 'enforce' });
    const teacher = await r.h.persona('Teacher');
    const [other, invokeOther] = ROUTES['classwork create (scheduling:create)'](r, OTHER);
    const [own, invokeOwn] = ROUTES['classwork create (scheduling:create)'](r, OWN);
    expect(await r.h.call(teacher, other as never, invokeOther as never)).toEqual({ allowed: false, status: 403 });
    expect(await r.h.call(teacher, own as never, invokeOwn as never)).toEqual({ allowed: true });
    expect(await r.h.call(teacher, other as never, invokeOther as never)).toEqual({ allowed: false, status: 403 });
  });

  it('enforce: a legacy classroom (primaryTeacherId / coTeacherIds, no staff[]) grants its teacher and co-teacher', async () => {
    const result = await table({ acadSectionStaffWrite: 'enforce' }, 'bulk marks (grades:create)', LEGACY);
    expect(result).toEqual(refusedAllBut(['TenantAdmin', 'Principal', 'Teacher', 'VicePrincipal']));
  });

  it('enforce: an assignment that ended yesterday, or begins tomorrow, grants nothing', async () => {
    const flags = { acadSectionStaffWrite: 'enforce' };
    expect(await one(flags, 'Teacher', 'classwork create (scheduling:create)', ENDED)).toEqual({ allowed: false, status: 403 });
    expect(await one(flags, 'Teacher', 'classwork create (scheduling:create)', UPCOMING)).toEqual({ allowed: false, status: 403 });
  });

  it('enforce: marks for another course than the classroom\'s are refused', async () => {
    const result = await one({ acadSectionStaffWrite: 'enforce' }, 'Staff', 'bulk marks (grades:create)', OWN,
      bulkMarks(OWN, '33333333-0000-4000-8000-000000000009'));
    expect(result).toEqual({ allowed: false, status: 403 });
  });

  describe('a granted mark reaches only the classroom\'s own students (ACAD-REVIEW-33)', () => {
    const flags = { acadSectionStaffWrite: 'enforce' };
    const marks = (r: Routes, studentId: string) => ({
      bulk: [
        { controller: GradesController, handler: GradesController.prototype.recordBulkGrades, body: bulkMarks(OWN, COURSE, studentId) },
        (t: any, req: any) => r.grades.recordBulkGrades(bulkMarks(OWN, COURSE, studentId) as never, t, req),
      ],
      one: [
        { controller: GradesController, handler: GradesController.prototype.recordGrade, body: oneMark(OWN, studentId) },
        (t: any, req: any) => r.grades.recordGrade(oneMark(OWN, studentId) as never, t, req),
      ],
    } as const);

    it.each(['bulk', 'one'] as const)('%s: a support teacher (Staff) on OWN marking a student enrolled only in OTHER is refused, nothing written', async (kind) => {
      const r = build(flags);
      const [spec, invoke] = marks(r, NEIGHBOUR)[kind];
      expect(await r.h.call(await r.h.persona('Staff'), spec as never, invoke as never))
        .toEqual({ allowed: false, status: 403, code: 'SECTION_STUDENT_NOT_ENROLLED' });
      expect(r.table.writes).toBe(0);
    });

    it('a Principal (grades:create by role) is not bound by the grant rule', async () => {
      const r = build(flags);
      expect(await r.h.call(
        await r.h.persona('Principal'),
        { controller: GradesController, handler: GradesController.prototype.recordGrade, body: oneMark(OTHER, NEIGHBOUR) } as never,
        ((t: any, req: any) => r.grades.recordGrade(oneMark(OTHER, NEIGHBOUR) as never, t, req)) as never,
      )).toEqual({ allowed: true });
    });

    it('an existing grade of another classroom is not re-marked through the grant', async () => {
      const r = build(flags);
      r.table.rows.push({ tenantId: TENANT, entityKey: EntityKeyBuilder.grade(STUDENT, COURSE, 'term-1'), studentId: STUDENT, courseId: COURSE, termId: 'term-1', schoolId: SCHOOL, sectionId: OTHER, assignments: [], version: 1 });
      const [spec, invoke] = marks(r, STUDENT).one;
      expect(await r.h.call(await r.h.persona('Staff'), spec as never, invoke as never))
        .toEqual({ allowed: false, status: 403, code: 'GRADE_OTHER_SECTION' });
      expect(r.table.writes).toBe(0);
    });
  });

  it('enforce: a request that names two classrooms is refused', async () => {
    const r = build({ acadSectionStaffWrite: 'enforce' });
    const outcome = await r.h.call(
      await r.h.persona('Teacher'),
      { controller: ClassworkController, handler: ClassworkController.prototype.createItem, query: { sectionId: OWN }, body: createItem(OTHER) },
      (t, req) => r.classwork.createItem(createItem(OTHER) as never, t as never, req),
    );
    expect(outcome).toEqual({ allowed: false, status: 403 });
    expect(r.table.writes).toBe(0);
  });

  it('enforce with the S1.B14 section scope on: the teacher of record still writes their own classroom', async () => {
    const flags = { acadSectionStaffWrite: 'enforce', acadSectionWriteScope: 'enforce' };
    expect(await one(flags, 'Teacher', 'classwork create (scheduling:create)', OWN)).toEqual({ allowed: true });
    expect(await one(flags, 'Teacher', 'classwork edit (scheduling:edit)', OWN)).toEqual({ allowed: true });
  });
});

/**
 * ACAD-REVIEW-37: the grant boundary on every `@SectionStaffWrite()` handler,
 * not only the routes driven end to end above. The permission guard decides the
 * grant, so each route runs through it for the 14 personas: on the caller's
 * own classroom the grant adds exactly the classroom's staff to the role
 * defaults; on a classroom they do not staff it adds nobody.
 */
describe('section-staff grant on every decorated route (ACAD-4.B01, ACAD-REVIEW-37)', () => {
  const controllers = [ClassworkController, ClassworkAttachmentsController, GradesController, SectionAttendanceController, DiaryController, LessonLogController];
  const decorated = controllers.flatMap((controller) => routesOf(controller)
    .filter((r) => Reflect.getMetadata(SECTION_STAFF_WRITE_KEY, r.handler))
    .map((r) => [`${r.method} ${r.path} (${controller.name}.${r.name})`, controller, r.handler] as const));

  it('covers all 24 decorated handlers', () => {
    expect(decorated).toHaveLength(24);
  });

  const run = (flags: Record<string, string>, controller: (typeof controllers)[number], handler: (...args: never[]) => unknown, sectionId: string) => {
    const { h } = build(flags);
    return roleTable(h, {
      controller, handler,
      params: { itemId: ITEM, topicId: 'topic-1', attachmentId: 'att-1', assignmentId: ITEM, date: day(0), studentId: STUDENT },
      query: { schoolId: SCHOOL, sectionId },
      body: { schoolId: SCHOOL, sectionId },
    }, async () => undefined);
  };

  it.each(decorated)('%s', async (_name, controller, handler) => {
    const off = await run({}, controller, handler, OWN);
    const allowedOff = (Object.keys(off) as Persona[]).filter((p) => off[p] === 'allow');
    expect(await run({ acadSectionStaffWrite: 'enforce' }, controller, handler, OWN)).toEqual(refusedAllBut([...new Set([...allowedOff, ...ON_STAFF])]));
    expect(await run({ acadSectionStaffWrite: 'enforce' }, controller, handler, OTHER)).toEqual(off);
    expect(['Parent', 'Student', 'NoRole', 'InactiveRole', 'ExpiredRole', 'OtherSchoolRole'].every((p) => off[p as Persona] === 403)).toBe(true);
  });
});
