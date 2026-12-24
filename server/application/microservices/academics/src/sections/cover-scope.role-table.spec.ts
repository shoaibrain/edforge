/**
 * #2392 — a cover teacher writes and reads attendance and classwork for the
 * classroom they cover, on the cover day only. Real guards, controllers,
 * services and DataScopeService over identity's real role rows (access
 * harness) and an in-memory academics table, as in the ACAD-1.B14 spec.
 */
import { createAccessHarness, SCHOOL, TENANT } from '../../../../test/access-harness';
import { ClassworkController } from '../classwork/classwork.controller';
import { ClassworkService } from '../classwork/classwork.service';
import { SectionAttendanceController } from '../section-attendance/section-attendance.controller';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import { GradesController } from '../grades/grades.controller';
import { GradesService } from '../grades/grades.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { DataScopeService } from '../common/services/data-scope.service';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import { CoverKeys } from './cover-offer.entity';

const OWN = '11111111-0000-4000-8000-000000000001';
const COVERED = '11111111-0000-4000-8000-000000000002';
const STUDENT = 'student-1';
const TEACHER_STAFF = 'staff-teacher';
const COVER_DAY = '2026-11-18';

type Row = Record<string, any>;

function section(sectionId: string, primaryTeacherId: string): Row {
  return {
    tenantId: TENANT, entityKey: `SECTION#${SCHOOL}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId: SCHOOL,
    primaryTeacherId, coTeacherIds: [], isActive: true, courseId: 'course-1', courseName: 'Maths',
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SECTION#${sectionId}`,
  };
}

function enrollment(sectionId: string, studentId: string): Row {
  return {
    tenantId: TENANT, entityKey: `SEC_ENROLL#${sectionId}#${studentId}`, studentId, sectionId, isActive: true,
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SEC_ENROLL#${sectionId}#${studentId}`,
  };
}

class AcademicsTable {
  rows: Row[] = [
    section(OWN, TEACHER_STAFF),
    section(COVERED, 'staff-absent'),
    enrollment(OWN, 'student-own'),
    enrollment(COVERED, STUDENT),
    {
      tenantId: TENANT, entityKey: `${CoverKeys.linkPrefix(SCHOOL, COVER_DAY, TEACHER_STAFF)}p1`, entityType: 'COVER_LINK',
      staffId: TEACHER_STAFF, sectionId: COVERED, classPeriodId: 'p1', absentStaffId: 'staff-absent',
    },
  ];
  writes = 0;
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    return this.rows.find(r => r.tenantId === tenantId && r.entityKey === entityKey) ?? null;
  }
  async query(_c: unknown, tenantId: string, prefix: string) {
    return { items: this.rows.filter(r => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix)), hasMore: false };
  }
  async queryGSI(_c: unknown, _i: string, pk: string, sk: string, _op: string, _f: string, values: Row = {}) {
    const items = this.rows.filter(r => r.gsi1pk === pk && String(r.gsi1sk).startsWith(sk)
      && (values[':isActive'] === undefined || r.isActive === values[':isActive']));
    return { items, hasMore: false };
  }
  async batchGetItems() { return []; }
  async putItem() { this.writes++; }
  async updateItem() { this.writes++; return {}; }
  async transactWrite() { this.writes++; }
}

const noop = new Proxy({}, { get: () => async () => undefined });

function build(cover: 'on' | 'off') {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSectionWriteScope: 'enforce', acadSectionStaffWrite: 'enforce', acadCoverOffers: cover } });
  const table = new AcademicsTable();
  const h = createAccessHarness({
    service: 'academics',
    guards: new Map([[PermissionGuard, (reflector, identity) => new PermissionGuard(reflector, identity, new SectionStaffAuthorityService(identity, table as never))]]),
  });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({
    staffId: userId === 'persona-teacher' ? TEACHER_STAFF : undefined,
  }));
  const dataScope = new DataScopeService(h.identityClient, table as never);
  const classwork = new ClassworkController(new ClassworkService(table as never, noop as never, dataScope, { check: async () => undefined } as never));
  const attendance = new SectionAttendanceController(
    new SectionAttendanceService(table as never, noop as never, h.identityClient, dataScope, noop as never, {} as never),
  );
  const audit = { put: () => table.putItem(), update: () => table.updateItem() };
  const grades = new GradesController(new GradesService(table as never, noop as never, { getDefaultPolicyEntity: async () => null } as never, dataScope, audit as never));
  return { h, table, classwork, attendance, grades };
}

const item = { sectionId: COVERED, schoolId: SCHOOL, type: 'assignment', title: 'Fractions', status: 'draft' };
const mark = {
  schoolId: SCHOOL, sectionId: COVERED, courseId: 'course-1', courseName: 'Maths', termId: 'term-1', academicYearId: 'year-1', teacherId: TEACHER_STAFF, studentId: STUDENT,
  assignment: { assignmentId: 'item-1', assignmentName: 'Quiz', assignmentType: 'quiz', possiblePoints: 10, earnedPoints: 7 },
};

async function teacherCalls(cover: 'on' | 'off', attendanceDate = COVER_DAY) {
  const { h, table, classwork, attendance, grades } = build(cover);
  const roll = { date: attendanceDate, schoolId: SCHOOL, sectionId: COVERED, records: [{ studentId: STUDENT, status: 'present' }] };
  const teacher = await h.persona('Teacher');
  const createItem = await h.call(
    teacher,
    { controller: ClassworkController, handler: ClassworkController.prototype.createItem, body: item },
    (tenant, req) => classwork.createItem(item as never, tenant as never, req),
  );
  const readClasswork = await h.call(
    teacher,
    { controller: ClassworkController, handler: ClassworkController.prototype.getSectionClasswork, query: { schoolId: SCHOOL, sectionId: COVERED } },
    (tenant, req) => classwork.getSectionClasswork(COVERED, SCHOOL, tenant as never, req),
  );
  const markAttendance = await h.call(
    teacher,
    { controller: SectionAttendanceController, handler: SectionAttendanceController.prototype.recordBulkSectionAttendance, body: roll },
    (tenant, req) => attendance.recordBulkSectionAttendance(roll as never, tenant as never, req),
  );
  const writes = table.writes;
  const recordGrade = await h.call(
    teacher,
    { controller: GradesController, handler: GradesController.prototype.recordGrade, body: mark },
    (tenant, req) => grades.recordGrade(mark as never, tenant as never, req),
  );
  return { createItem, readClasswork, markAttendance, recordGrade, writes, gradeWrites: table.writes - writes };
}

function today(date: string) {
  jest.useFakeTimers({ now: new Date(`${date}T06:00:00Z`), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
}

afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const refused = { allowed: false, status: 403, code: 'SECTION_OUT_OF_SCOPE' };

describe('cover teacher: attendance and classwork for the covered classroom, that day (#2392)', () => {
  it('cover day: classwork write and read, and the roll call, are allowed', async () => {
    today(COVER_DAY);
    const out = await teacherCalls('on');
    expect(out.createItem).toEqual({ allowed: true });
    expect(out.readClasswork).toEqual({ allowed: true });
    expect(out.markAttendance).toEqual({ allowed: true });
    expect(out.writes).toBeGreaterThan(0);
  });

  it('cover day: a mark (grades) for the covered classroom is refused', async () => {
    today(COVER_DAY);
    const out = await teacherCalls('on');
    expect(out.recordGrade).toMatchObject({ allowed: false, status: 403 });
    expect(out.gradeWrites).toBe(0);
  });

  it('the next day the same calls are refused', async () => {
    today('2026-11-19');
    const out = await teacherCalls('on');
    // A Teacher holds no classwork write by role: the guard refuses once no cover grants it.
    expect(out.createItem).toMatchObject({ allowed: false, status: 403 });
    expect(out.readClasswork).toEqual(refused);
    expect(out.markAttendance).toMatchObject({ allowed: false, status: 403 });
    expect(out.writes).toBe(0);
  });

  it('cover day: a roll call for another date is refused', async () => {
    today(COVER_DAY);
    const out = await teacherCalls('on', '2026-11-17');
    expect(out.markAttendance).toMatchObject({ allowed: false, status: 403 });
  });

  it('switch off: no cover', async () => {
    today(COVER_DAY);
    const out = await teacherCalls('off');
    // A Teacher holds no classwork write by role: the guard refuses once no cover grants it.
    expect(out.createItem).toMatchObject({ allowed: false, status: 403 });
    expect(out.readClasswork).toEqual(refused);
    expect(out.markAttendance).toMatchObject({ allowed: false, status: 403 });
  });
});
