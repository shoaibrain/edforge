/**
 * ACAD-1.B14 (#1252.1 scope): classwork and section-attendance writes check the
 * classroom, not only the student. Real guards, controllers, services and
 * DataScopeService over identity's real role rows (access harness) and an
 * in-memory academics table that returns one row per query page.
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { ClassworkController } from './classwork.controller';
import { ClassworkService } from './classwork.service';
import { SectionAttendanceController } from '../section-attendance/section-attendance.controller';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';

const OWN = '11111111-0000-4000-8000-000000000001';
const OTHER = '11111111-0000-4000-8000-000000000002';
const FOREIGN = '11111111-0000-4000-8000-000000000003';
const STUDENT = 'student-1';
const TEACHER_STAFF = 'staff-teacher';
const ONLY_ON_LAST_PAGE = 'staff-many-sections';

type Row = Record<string, any>;

function section(schoolId: string, sectionId: string, primaryTeacherId: string): Row {
  return {
    tenantId: TENANT, entityKey: `SECTION#${schoolId}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId,
    primaryTeacherId, coTeacherIds: [], isActive: true, courseId: 'course-1', courseName: 'Maths',
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, schoolId), gsi1sk: `SECTION#${sectionId}`,
  };
}

function enrollment(sectionId: string): Row {
  return {
    tenantId: TENANT, entityKey: `SEC_ENROLL#${sectionId}#${STUDENT}`, studentId: STUDENT, sectionId, isActive: true,
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SEC_ENROLL#${sectionId}#${STUDENT}`,
  };
}

/** One row per page, so a scope read that stops after page one is visible. */
class AcademicsTable {
  rows: Row[] = [
    section(SCHOOL, OWN, TEACHER_STAFF),
    section(SCHOOL, OTHER, 'staff-other'),
    section(OTHER_SCHOOL, FOREIGN, TEACHER_STAFF),
    ...Array.from({ length: 4 }, (_, i) => section(SCHOOL, `filler-${i}`, 'staff-filler')),
    section(SCHOOL, '11111111-0000-4000-8000-000000000009', ONLY_ON_LAST_PAGE),
    enrollment(OWN),
    enrollment(OTHER),
    enrollment(FOREIGN),
  ];
  writes = 0;
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    return this.rows.find(r => r.tenantId === tenantId && r.entityKey === entityKey) ?? null;
  }
  async queryGSI(_c: unknown, _i: string, pk: string, sk: string, _op: string, _f: string, values: Row = {}, _n?: unknown, _l?: number, _s?: boolean, start?: Row) {
    const matches = this.rows.filter(r => r.gsi1pk === pk && String(r.gsi1sk).startsWith(sk)
      && (values[':teacherId'] === undefined || r.primaryTeacherId === values[':teacherId'] || r.coTeacherIds?.includes(values[':teacherId']))
      && (values[':isActive'] === undefined || r.isActive === values[':isActive']));
    const offset = start ? Number(start.offset) : 0;
    const items = matches.slice(offset, offset + 1);
    const more = offset + 1 < matches.length;
    return { items, hasMore: more, lastEvaluatedKey: more ? Buffer.from(JSON.stringify({ offset: offset + 1 })).toString('base64') : undefined };
  }
  async batchGetItems() { return []; }
  async putItem() { this.writes++; }
  async updateItem() { this.writes++; return {}; }
  async transactWrite() { this.writes++; }
}

const noop = new Proxy({}, { get: () => async () => undefined });

function build(mode: string) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionWriteScope: mode } });
  const h = createAccessHarness({ service: 'academics' });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({
    staffId: userId === 'persona-teacher' ? TEACHER_STAFF : userId === 'many-sections' ? ONLY_ON_LAST_PAGE : undefined,
  }));
  const table = new AcademicsTable();
  const dataScope = new DataScopeService(h.identityClient, table as never);
  const classwork = new ClassworkController(new ClassworkService(table as never, noop as never, dataScope, { check: async () => undefined } as never));
  const attendance = new SectionAttendanceController(
    new SectionAttendanceService(table as never, noop as never, h.identityClient, dataScope, noop as never, {} as never),
  );
  return { h, table, classwork, attendance };
}

async function routes(mode: string, sectionId: string, schoolId = SCHOOL) {
  const { h, classwork } = build(mode);
  const classworkTable = await roleTable(
    h,
    { controller: ClassworkController, handler: ClassworkController.prototype.createItem, query: { schoolId: SCHOOL } },
    (tenant, req) => classwork.createItem({ sectionId, schoolId, type: 'assignment', title: 'Fractions', status: 'draft' }, tenant as never, req),
  );
  const second = build(mode);
  const attendance = second.attendance;
  const attendanceTable = await roleTable(
    second.h,
    { controller: SectionAttendanceController, handler: SectionAttendanceController.prototype.recordBulkSectionAttendance, query: { schoolId: SCHOOL } },
    (tenant, req) => attendance.recordBulkSectionAttendance(
      { date: '2026-11-18', schoolId, sectionId, records: [{ studentId: STUDENT, status: 'present' }] } as never, tenant as never, req,
    ),
  );
  return { classworkTable, attendanceTable };
}

const classworkWriters: Record<Persona, 'allow' | number> = {
  TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 403, Teacher: 403, Accountant: 403, Staff: 403,
  Counselor: 403, Nurse: 403, Parent: 403, Student: 403, NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
};

afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe('classroom scope on classwork and section-attendance writes (ACAD-1.B14)', () => {
  it('enforce: the teacher of record writes their own classroom', async () => {
    const { classworkTable, attendanceTable } = await routes('enforce', OWN);
    const permissions = await routes('off', OWN);
    expect(classworkTable).toEqual(permissions.classworkTable);
    expect(attendanceTable).toEqual(permissions.attendanceTable);
    expect(attendanceTable.Teacher).toBe('allow');
  });

  it('enforce: another teacher\'s classroom is refused even when the student is shared', async () => {
    const off = await routes('off', OTHER);
    expect(off.attendanceTable.Teacher).toBe('allow');

    const { classworkTable, attendanceTable } = await routes('enforce', OTHER);
    expect(attendanceTable).toEqual({ ...off.attendanceTable, Teacher: 403 });
    expect(classworkTable).toEqual(off.classworkTable);
  });

  it('enforce: a classroom at another school is refused for school-wide roles', async () => {
    const off = await routes('off', FOREIGN);
    const { classworkTable, attendanceTable } = await routes('enforce', FOREIGN);
    const refused = (table: Record<Persona, 'allow' | number>) =>
      // Off mode lets a school-wide role through to the write, which finds no such classroom at this school (404, #1721).
      Object.fromEntries(PERSONAS.map(p => [p, table[p] === 'allow' || table[p] === 404 ? 403 : table[p]]));
    expect(classworkTable).toEqual(refused(off.classworkTable));
    expect(attendanceTable).toEqual(refused(off.attendanceTable));
    expect(off.classworkTable).toEqual(classworkWriters);
  });

  it('enforce refuses with SECTION_OUT_OF_SCOPE and writes nothing', async () => {
    const { h, table, classwork } = build('enforce');
    const outcome = await h.call(
      await h.persona('Principal'),
      { controller: ClassworkController, handler: ClassworkController.prototype.createItem, query: { schoolId: SCHOOL } },
      (tenant, req) => classwork.createItem({ sectionId: FOREIGN, schoolId: SCHOOL, type: 'assignment', title: 'x', status: 'draft' }, tenant as never, req),
    );
    expect(outcome).toEqual({ allowed: false, status: 403, code: 'SECTION_OUT_OF_SCOPE' });
    expect(table.writes).toBe(0);
  });

  it('warn counts the would-be refusal and lets the write through', async () => {
    const lines: string[] = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(((line: string) => { lines.push(line); return true; }) as never);
    const { attendanceTable } = await routes('warn', OTHER);
    expect(attendanceTable.Teacher).toBe('allow');
    expect(lines.some(l => l.includes('"AcadSectionWriteScope":1') && l.includes('"Mode":"warn"'))).toBe(true);
  });

  it('warn lets the write through when the scope check itself fails; enforce does not', async () => {
    const lines: string[] = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(((line: string) => { lines.push(line); return true; }) as never);
    const body = { sectionId: OWN, schoolId: SCHOOL, type: 'assignment', title: 'Fractions', status: 'draft' } as const;
    const attempt = (mode: string) => {
      const { h, table, classwork } = build(mode);
      jest.spyOn(table, 'getItem').mockRejectedValue(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
      const outcome = h.persona('Principal').then(user => h.call(
        user,
        { controller: ClassworkController, handler: ClassworkController.prototype.createItem, query: { schoolId: SCHOOL } },
        (tenant, req) => classwork.createItem(body, tenant as never, req),
      ));
      return { outcome, table };
    };

    const warned = attempt('warn');
    expect(await warned.outcome).toEqual({ allowed: true });
    expect(warned.table.writes).toBe(1);
    expect(lines.some(l => l.includes('"AcadSectionWriteScope":1') && l.includes('"reason":"check_failed"'))).toBe(true);

    const enforced = attempt('enforce');
    await expect(enforced.outcome).rejects.toThrow('throttled');
    expect(enforced.table.writes).toBe(0);
  });

  it('a teacher whose classroom is past the first page of the school\'s classrooms is in scope', async () => {
    const { h } = build('enforce');
    await h.user('many-sections', ['Teacher']);
    const sectionId = '11111111-0000-4000-8000-000000000009';
    const scope = await new DataScopeService(h.identityClient, new AcademicsTable() as never)
      .resolveScope('many-sections', SCHOOL, { tenantId: TENANT, userId: 'many-sections', email: '', role: 'User', jwtToken: 'user-jwt' });
    expect(scope.sectionIds).toEqual([sectionId]);
  });
});
