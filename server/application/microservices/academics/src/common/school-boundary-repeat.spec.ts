import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { ACADEMIC_FLAGS } from '@app/common-utils/academic-flags';
import { PermissionGuard } from './guards/permission.guard';
import { DataScopeService } from './services/data-scope.service';
import { DynamoDBClientService } from './services/dynamodb-client.service';
import { AcademicAuditService } from './services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder } from './entities/base.entity';
import { sectionEnrollmentKey } from './entities/section-enrollment.entity';
import { AttendancePolicyResolverService } from '../attendance/attendance-policy-resolver.service';
import { CutoverGate } from '../attendance-day/cutover-gate';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import { SectionAttendanceController } from '../section-attendance/section-attendance.controller';
import { SchoolAttendancDerivationService } from './services/school-attendance-derivation.service';
import { GradesService } from '../grades/grades.service';
import { GradesController } from '../grades/grades.controller';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { EnrollmentController } from '../enrollment/enrollment.controller';
import { ExamCoursesService } from '../exams/exam-courses.service';
import { ExamCoursesController } from '../exams/exam-courses.controller';
import { ResultCardsService } from '../results/result-cards.service';
import { ResultCardsController } from '../results/result-cards.controller';
import { StudentsService } from '../students/students.service';
import { StudentsController } from '../students/students.controller';
import { StudentWriteSchoolGuard } from '../students/student-write-school.guard';

jest.unmock('@aws-sdk/lib-dynamodb');
jest.unmock('@aws-sdk/client-dynamodb');
jest.unmock('@aws-sdk/util-dynamodb');
jest.mock('@app/logger', () => ({ AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: jest.fn() })) }));

/**
 * Every write that now checks the record's school, done the normal way and then
 * done again or edited, at the caller's own school. Made-up data. The database is
 * an in-memory table, so a second write reads what the first one saved.
 */
const T = 'tenant-1';
const A = '11111111-1111-4111-8111-111111111111';
const [S, S2, SEC, COURSE, TERM, YEAR, EXAM, EC, CARD, ENR, TEACHER, CARD2] = Array.from({ length: 12 }, (_, i) => `${String(i + 2).repeat(8).slice(0, 8)}-0000-4000-8000-00000000000${i.toString(16)}`);
const DATE = '2026-12-23';

function table(seed: Record<string, any>[]) {
  const rows = new Map<string, any>(seed.map((r) => [r.entityKey, { tenantId: T, ...r }]));
  const check = (key: string, condition?: string) => {
    if (condition?.startsWith('attribute_not_exists(entityKey)') && rows.has(key)) {
      throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    }
  };
  const put = (input: any) => { check(input.Item.entityKey, input.ConditionExpression); rows.set(input.Item.entityKey, { ...input.Item }); };
  const update = (input: any) => {
    const row: any = { ...(rows.get(input.Key.entityKey) ?? input.Key) };
    const name = (n: string) => input.ExpressionAttributeNames?.[n.trim()] ?? n.trim();
    const value = (v: string): any => {
      const absent = v.match(/^if_not_exists\(([^,]+),\s*(:\w+)\)(?:\s*\+\s*(:\w+))?$/);
      if (absent) return (row[name(absent[1])] ?? input.ExpressionAttributeValues[absent[2]]) + (absent[3] ? input.ExpressionAttributeValues[absent[3]] : 0);
      return v.startsWith(':') ? input.ExpressionAttributeValues[v] : row[name(v)];
    };
    for (const [, verb, list] of String(input.UpdateExpression).matchAll(/(SET|REMOVE|ADD)\s+(.*?)(?=\s+(?:SET|REMOVE|ADD)\s+|$)/g)) {
      for (const part of list.split(/,(?![^(]*\))/)) {
        if (verb === 'REMOVE') delete row[name(part)];
        else if (verb === 'ADD') { const [n, v] = part.trim().split(/\s+/); row[name(n)] = (row[name(n)] ?? 0) + value(v); }
        else { const at = part.indexOf('='); row[name(part.slice(0, at))] = value(part.slice(at + 1).trim()); }
      }
    }
    rows.set(input.Key.entityKey, row);
    return row;
  };
  const query = (input: any) => {
    const index = String(input.IndexName ?? '').toLowerCase();
    const values = input.ExpressionAttributeValues ?? {};
    const strings = Object.values(values).filter((v): v is string => typeof v === 'string');
    const prefix = String(input.KeyConditionExpression).match(/begins_with\([^,]+,\s*(:\w+)\)/)?.[1];
    const filter = String(input.FilterExpression ?? '');
    const equals = /\bOR\b|\(/.test(filter) ? [] : [...filter.matchAll(/([#\w]+)\s*=\s*(:\w+)/g)];
    return [...rows.values()].filter((r) => equals.every(([, n, v]) => r[input.ExpressionAttributeNames?.[n] ?? n] === values[v]) && (index ? strings.includes(r[`${index}pk`]) : true)
      && (!prefix || String(r[index ? `${index}sk` : 'entityKey']).startsWith(values[prefix]))
      && (!values[':schoolId'] || r.schoolId === values[':schoolId']));
  };
  const send = async (cmd: any) => {
    const input = cmd.input;
    switch (cmd.constructor.name) {
      case 'GetCommand': return { Item: rows.get(input.Key.entityKey) };
      case 'BatchGetCommand':
        return { Responses: Object.fromEntries(Object.entries<any>(input.RequestItems).map(([t, v]) => [t, v.Keys.map((k: any) => rows.get(k.entityKey)).filter(Boolean)])) };
      case 'QueryCommand': { const items = query(input); return { Items: items, Count: items.length }; }
      case 'PutCommand': put(input); return {};
      case 'UpdateCommand': return { Attributes: update(input) };
      case 'DeleteCommand': rows.delete(input.Key.entityKey); return {};
      case 'TransactWriteCommand':
        for (const t of input.TransactItems) {
          if (t.Put) put(t.Put);
          if (t.Update) update(t.Update);
          if (t.Delete) rows.delete(t.Delete.Key.entityKey);
        }
        return {};
      default: throw new Error(`unfaked ${cmd.constructor.name}`);
    }
  };
  const db: any = new DynamoDBClientService();
  db.getClient = async () => ({ send });
  return { db, rows };
}

const seed = () => [
  { entityKey: EntityKeyBuilder.student(S), studentId: S, primarySchoolId: A, status: 'active', firstName: 'Made', lastName: 'Up', version: 1 },
  { entityKey: EntityKeyBuilder.student(S2), studentId: S2, primarySchoolId: A, status: 'pending', firstName: 'New', lastName: 'Child', version: 1 },
  { entityKey: EntityKeyBuilder.section(A, SEC), sectionId: SEC, schoolId: A, courseId: COURSE, courseName: 'Maths', academicYearId: YEAR, isActive: true, primaryTeacherId: TEACHER, version: 1 },
  { entityKey: sectionEnrollmentKey(A, SEC, S), sectionId: SEC, schoolId: A, studentId: S, isActive: true, gsi1pk: GSIKeyBuilder.schoolScope(T, A), gsi1sk: `SEC_ENROLL#${SEC}#${S}` },
  { entityKey: EntityKeyBuilder.exam(A, EXAM), examId: EXAM, schoolId: A, status: 'draft', isActive: true, academicYearId: YEAR, termId: TERM, startDate: '2026-12-01', endDate: '2026-12-31', version: 1 },
  { entityKey: EntityKeyBuilder.examCourse(EXAM, EC), examId: EXAM, examCourseId: EC, schoolId: A, courseId: COURSE, maxMarks: 100, passingMarks: 40, isActive: true, version: 1 },
  ...[CARD, CARD2].map((cardId) => ({ entityKey: EntityKeyBuilder.resultCard(ENR, cardId), cardId, enrollmentId: ENR, schoolId: A, studentId: S, examId: EXAM, sectionId: SEC, status: 'draft', isActive: true, version: 1, courseScores: [], gsi3pk: `exam#${EXAM}`, gsi3sk: `result-card#${cardId}` })),
];

type Role = 'Teacher' | 'Principal' | 'OfficeStaff';
const scopeOf = (role: Role) => role === 'Teacher'
  ? { type: 'section' as const, schoolId: A, role, sectionIds: [SEC], studentIds: [S], sections: [{ sectionId: SEC, courseId: COURSE, studentIds: [S] }] }
  : { type: 'school' as const, schoolId: A, role };

function app(role: Role, records = seed()) {
  const { db, rows } = table(records);
  const silent: any = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => undefined) });
  const identity: any = new Proxy({
    checkPermission: async (_u: string, _r: string, _a: string, schoolId: string) => ({ allowed: schoolId === A }),
    getAcademicYear: async () => ({ yearId: YEAR, startDate: '2026-01-01', endDate: '2027-12-31', status: 'active' }),
    getAcademicYears: async () => [{ yearId: YEAR, startDate: '2026-01-01', endDate: '2027-12-31', status: 'active' }],
    getCalendarDate: async () => ({ date: DATE, isInstructionalDay: true, isWeekend: false, isHoliday: false, calendarEvents: [] }),
  }, { get: (t: any, p) => (p in t ? t[p] : p === 'then' ? undefined : async () => null) });
  const scope: any = Object.assign(Object.create(DataScopeService.prototype), {
    dynamoDBClient: db, identityClient: identity, logger: { debug() {}, warn() {}, log() {}, error() {} },
    resolveScope: async () => scopeOf(role),
  });
  const audit = new AcademicAuditService(db);
  const policies = new AttendancePolicyResolverService(identity, { getArchetype: async () => 'GENERIC' } as any);
  const derivation = new SchoolAttendancDerivationService(db, policies);
  const services = new Map<any, any>([
    [SectionAttendanceController, new SectionAttendanceController(new SectionAttendanceService(db, silent, identity, scope, derivation, audit))],
    [GradesController, new GradesController(new GradesService(db, silent, { getDefaultPolicyEntity: async () => null } as any, scope, audit))],
    [EnrollmentController, new (EnrollmentController as any)(Object.assign(new EnrollmentService(db, identity, scope, silent, {} as any, audit), { financeWebhooks: silent }), silent, silent)],
    [ExamCoursesController, new (ExamCoursesController as any)(new ExamCoursesService(db, silent, { check: async () => {}, assertAligned: async () => {} } as any))],
    [ResultCardsController, new (ResultCardsController as any)(Object.assign(new (ResultCardsService as any)(db, silent, silent), { withReadPositions: async (c: any) => c }), silent)],
    [StudentsController, new (StudentsController as any)(new (StudentsService as any)(db, silent, identity, silent, scope, silent, silent, silent, silent, audit), silent, silent, silent, silent, silent, silent, silent, silent, silent)],
  ]);
  const guard = new PermissionGuard(new Reflector(), identity, undefined, scope, undefined, db);
  const writeGuard = new StudentWriteSchoolGuard(db);
  const tenant = { userId: 'user-a', tenantId: T, globalRole: 'StandardUser', email: 'a@example.test' };

  /** The route as a request reaches it: the guard, the parameter decorators, the handler. */
  const call = Object.assign(run, { answer: undefined as any });
  async function run(controller: any, handler: string, input: { params?: any; query?: any; body?: any }): Promise<string> {
    const request: any = { user: tenant, params: input.params ?? {}, query: input.query ?? { schoolId: A }, body: input.body ?? {}, headers: { authorization: 'Bearer t' }, method: 'POST', path: handler };
    const context: any = { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => controller.prototype[handler], getClass: () => controller };
    try {
      await guard.canActivate(context);
      if ((Reflect.getMetadata('__guards__', controller.prototype[handler]) ?? []).includes(StudentWriteSchoolGuard)) await writeGuard.canActivate(context);
      const args: unknown[] = [];
      for (const [key, arg] of Object.entries<any>(Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, handler))) {
        const type = Number(key.split(':')[0]);
        if (key.includes('__customRouteArgs__')) args[arg.index] = /tenant/i.test(String(arg.factory)) ? tenant : await arg.factory(arg.data, context);
        else if (type === 0) args[arg.index] = request;
        else if (type === 3) args[arg.index] = arg.data ? request.body[arg.data] : request.body;
        else if (type === 4) args[arg.index] = arg.data ? request.query[arg.data] : request.query;
        else if (type === 5) args[arg.index] = arg.data ? request.params[arg.data] : request.params;
      }
      const answer = await services.get(controller)[handler](...args);
      call.answer = answer;
      return 'ok';
    } catch (error: any) {
      return `${error.status ?? error.name} ${error.response?.code ?? error.message}`.slice(0, 120);
    }
  }
  return { call, rows };
}

const mark = (status: string) => ({ schoolId: A, sectionId: SEC, date: DATE, studentId: S, status, academicYearId: YEAR });
const marks = (status: string) => ({ schoolId: A, sectionId: SEC, date: DATE, academicYearId: YEAR, records: [{ studentId: S, studentName: 'Made Up', status }] });
const grade = (assignmentId: string, earnedPoints: number) => ({
  studentId: S, schoolId: A, sectionId: SEC, courseId: COURSE, termId: TERM, academicYearId: YEAR, teacherId: TEACHER,
  assignment: { assignmentId, assignmentName: 'Test', assignmentType: 'test', earnedPoints, possiblePoints: 100 },
});
const grades = (earnedPoints: number) => { const { studentId, assignment, ...rest } = grade('as-bulk', earnedPoints); return { ...rest, assignment, grades: [{ studentId, earnedPoints }] }; };
const at = { date: DATE, sectionId: SEC, studentId: S };

async function everything(role: Role) {
  const { call, rows } = app(role);
  const out: Record<string, string> = {};
  const step = async (name: string, ...args: Parameters<typeof call>) => { out[name] = await call(...args); };
  const SA = SectionAttendanceController, G = GradesController, EX = ExamCoursesController, RC = ResultCardsController, EN = EnrollmentController;
  await step('mark', SA, 'recordSectionAttendance', { body: mark('present') });
  await step('mark again', SA, 'recordSectionAttendance', { body: mark('late') });
  await step('mark edited', SA, 'updateSectionAttendance', { params: at, body: { status: 'absent' } });
  await step('class marked', SA, 'recordBulkSectionAttendance', { body: marks('present') });
  await step('class marked again', SA, 'recordBulkSectionAttendance', { body: marks('absent') });
  await step('mark cleared', SA, 'clearSectionAttendance', { params: at });
  await step('mark after clear', SA, 'recordSectionAttendance', { body: mark('present') });
  await step('grade', G, 'recordGrade', { body: grade('as-1', 50) });
  await step('grade edited', G, 'recordGrade', { body: grade('as-1', 60) });
  await step('second assignment', G, 'recordGrade', { body: grade('as-2', 70) });
  await step('class grades', G, 'recordBulkGrades', { body: grades(80) });
  await step('class grades again', G, 'recordBulkGrades', { body: grades(90) });
  await step('exam subject edited', EX, 'updateExamCourse', { params: { examId: EXAM, examCourseId: EC }, body: { maxMarks: 90 } });
  await step('exam subject edited again', EX, 'updateExamCourse', { params: { examId: EXAM, examCourseId: EC }, body: { maxMarks: 80 } });
  await step('exam subject removed', EX, 'removeExamCourse', { params: { examId: EXAM, examCourseId: EC } });
  const card = { params: { cardId: CARD }, query: { schoolId: A, enrollmentId: ENR } };
  await step('remark', RC, 'updateRemark', { ...card, body: { remark: 'good' } });
  await step('remark edited', RC, 'updateRemark', { ...card, body: { remark: 'better' } });
  await step('conduct', RC, 'updateConduct', { ...card, body: { conductGrade: 'A' } });
  await step('published', RC, 'publishResultCard', { ...card, body: {} });
  await step('class published', RC, 'bulkAction', { query: { action: 'publish' }, body: { schoolId: A, examId: EXAM } });
  out['every card published'] = [CARD, CARD2].every((id) => rows.get(EntityKeyBuilder.resultCard(ENR, id)).status === 'published') ? 'ok' : 'no';
  const enrol = { body: { studentId: S2, schoolId: A, academicYearId: YEAR, gradeLevel: '5', enrollmentDate: DATE } };
  await step('enrolled', EN, 'createEnrollment', enrol);
  await step('enrolled again', EN, 'createEnrollment', enrol);
  return out;
}

describe('the normal writes, and doing them again, still work at the caller\'s own school', () => {
  beforeAll(() => { jest.spyOn(CutoverGate.prototype, 'isOpen').mockResolvedValue(true); });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  describe.each(['off', 'on'])('every academic switch %s', (mode) => {
    beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: Object.fromEntries(Object.keys(ACADEMIC_FLAGS).map((k) => [k, mode])) }); });
    it.each(['Teacher', 'Principal', 'OfficeStaff'] as Role[])('%s', async (role) => {
      const out = await everything(role);
      const refused = Object.fromEntries(Object.entries(out).filter(([, result]) => result !== 'ok'));
      expect(refused).toEqual(role === 'Teacher'
        ? { enrolled: '403 You do not have access to enroll this student', 'enrolled again': '403 You do not have access to enroll this student' }
        : { 'enrolled again': '409 Student already enrolled in this school for this academic year' });
    });
  });
});

const B = '99999999-9999-4999-8999-999999999999';
const NONE = '88888888-8888-4888-8888-888888888888';
const card = { cardId: CARD };
const exam = { examId: EXAM, examCourseId: EC };
/** handler → the controller, the path, and whatever the request carries besides the school. */
const ROUTES: Array<[string, any, string, { params: any; query?: any; body?: any }]> = [
  ['read a student', StudentsController, 'getStudent', { params: { id: S } }],
  ['edit a student', StudentsController, 'updateStudent', { params: { id: S }, body: { firstName: 'Edited' } }],
  ['edit descriptors', StudentsController, 'updateStudentDescriptors', { params: { id: S }, body: { citizenshipStatusDescriptor: 'x' } }],
  ['edit an exam subject', ExamCoursesController, 'updateExamCourse', { params: exam, body: { maxMarks: 90 } }],
  ['remove an exam subject', ExamCoursesController, 'removeExamCourse', { params: exam }],
  ['read a result card', ResultCardsController, 'getResultCard', { params: card, query: { enrollmentId: ENR } }],
  ['write conduct', ResultCardsController, 'updateConduct', { params: card, query: { enrollmentId: ENR }, body: { conductGrade: 'A' } }],
  ['write a remark', ResultCardsController, 'updateRemark', { params: card, query: { enrollmentId: ENR }, body: { remark: 'good' } }],
  ['publish a card', ResultCardsController, 'publishResultCard', { params: card, query: { enrollmentId: ENR }, body: {} }],
];
const seededAt = (school: string) => seed().map((row: any) => ({ ...row, ...(row.schoolId && { schoolId: school }), ...(row.primarySchoolId && { primarySchoolId: school }) }));
const steady = (value: unknown) => JSON.stringify(value ?? null, (k, v) => (/At$|^entitySk|timestamp/i.test(k) ? undefined : v));

describe.each(['Teacher', 'Principal', 'OfficeStaff'] as Role[])('a %s naming no school is checked at the record\'s own', (role) => {
  it.each(ROUTES)('%s', async (_name, controller, handler, input) => {
    for (const records of [seed, () => seededAt(B)]) {
      const school = records === seed ? A : B;
      const named = app(role, records());
      const bare = app(role, records());
      const expected = await named.call(controller, handler, { ...input, query: { ...input.query, schoolId: school } });
      expect(await bare.call(controller, handler, { ...input, query: { ...input.query } })).toBe(expected);
      expect(steady(bare.call.answer)).toBe(steady(named.call.answer));
    }
  });

  it.each(ROUTES)('%s: no such record is still a missing school', async (_name, controller, handler, input) => {
    const params = Object.fromEntries(Object.keys(input.params).map((k) => [k, NONE]));
    expect(await app(role).call(controller, handler, { ...input, params, query: { ...input.query } })).toMatch(/^400 Missing required parameter/);
  });
});
