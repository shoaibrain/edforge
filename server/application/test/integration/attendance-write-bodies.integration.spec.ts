/**
 * ACAD-1.B07 review fix: the school attendance writes (POST, POST bulk, PATCH)
 * run through the real global Zod pipe and the strict-body interceptor over
 * DynamoDB Local. Invalid values are refused before anything is written,
 * the PATCH keeps its optimistic version check, and under
 * acadStrictDtos=enforce an unknown field refuses the whole request.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { IdentityClientService } from '../../microservices/academics/src/common/services/identity-client.service';
import { DataScopeService } from '../../microservices/academics/src/common/services/data-scope.service';
import { AttendanceController } from '../../microservices/academics/src/attendance/attendance.controller';
import { AttendanceService } from '../../microservices/academics/src/attendance/attendance.service';
import { AttendancePolicyResolverService } from '../../microservices/academics/src/attendance/attendance-policy-resolver.service';
import { SchoolCalendarService } from '../../microservices/academics/src/common/services/school-calendar.service';
import { MonthlyReportService } from '../../microservices/academics/src/attendance/monthly-report.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('school attendance write bodies (DynamoDB Local, ACAD-1.B07 review)', () => {
  const table = uniqueTableName('attendance-bodies');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const oldTable = process.env.TABLE_NAME;
  let app: INestApplication;
  let ddb: DynamoDBClientService;
  let day = 1;

  const nextDate = () => `2026-10-${String(day++).padStart(2, '0')}`;
  const read = async (date: string, studentId: string) =>
    ddb.getItem<Record<string, unknown>>(client, tenantId, `SCH_ATTEND#${date}#${studentId}`, true);
  const http = () => request(app.getHttpServer());
  const record = (date: string, studentId: string) =>
    http().post('/academics/attendance').send({ studentId, schoolId, date, status: 'absent', notes: 'Fever' });
  const patch = (date: string, studentId: string, body: object) =>
    http().patch(`/academics/attendance/${date}/${studentId}`).query({ schoolId }).send(body);
  const mode = (value?: string) => {
    if (value) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStrictDtos: value } });
    else delete process.env.CORE_FLAGS_JSON;
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const module = await Test.createTestingModule({
      controllers: [AttendanceController],
      providers: [
        AttendanceService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: { publishAttendanceRecorded: async () => undefined, publishBulkAttendanceRecorded: async () => undefined } },
        { provide: IdentityClientService, useValue: { getCalendarDate: async () => null } },
        { provide: DataScopeService, useValue: { resolveScope: async () => ({}), isStudentInScope: () => true } },
        { provide: AttendancePolicyResolverService, useValue: {} },
        { provide: SchoolCalendarService, useValue: {} },
        { provide: MonthlyReportService, useValue: {} },
        { provide: AcademicAuditService, useFactory: () => new AcademicAuditService(ddb) },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'operator-1', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });

  afterEach(() => mode());

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('records a valid body and refuses an invalid one before writing', async () => {
    const date = nextDate();
    const studentId = randomUUID();
    await record(date, studentId).expect(201);
    expect(await read(date, studentId)).toMatchObject({ status: 'absent', note: 'Fever', version: 1 });

    const other = randomUUID();
    await http().post('/academics/attendance').send({ studentId: other, schoolId, date, status: 'gone' }).expect(400);
    await http().post('/academics/attendance').send({ studentId: 'not-a-uuid', schoolId, date, status: 'present' }).expect(400);
    expect(await read(date, other)).toBeFalsy();
  });

  it('records a bulk body and refuses an empty one', async () => {
    const date = nextDate();
    const [first, second] = [randomUUID(), randomUUID()];
    await http().post('/academics/attendance/bulk').send({
      date, schoolId, records: [{ studentId: first, status: 'present' }, { studentId: second, status: 'late', notes: 'Bus' }],
    }).expect(201);
    expect(await read(date, first)).toMatchObject({ status: 'present' });
    expect(await read(date, second)).toMatchObject({ status: 'late' });
    await http().post('/academics/attendance/bulk').send({ date, schoolId, records: [] }).expect(400);
  });

  it('keeps the PATCH version check: a stale version is 409, the current one saves', async () => {
    const date = nextDate();
    const studentId = randomUUID();
    await record(date, studentId).expect(201);

    await patch(date, studentId, { status: 'excused', excuseType: 'medical', expectedVersion: 5 }).expect(409);
    expect(await read(date, studentId)).toMatchObject({ status: 'absent', version: 1 });

    await patch(date, studentId, { status: 'excused', excuseType: 'medical', expectedVersion: 1 }).expect(200);
    expect(await read(date, studentId)).toMatchObject({ status: 'excused', excuseType: 'medical', version: 2 });
  });

  it('off: an unknown PATCH field is dropped and the rest saves', async () => {
    const date = nextDate();
    const studentId = randomUUID();
    await record(date, studentId).expect(201);
    await patch(date, studentId, { status: 'late', archived: true }).expect(200);
    const saved = await read(date, studentId);
    expect(saved).toMatchObject({ status: 'late', version: 2 });
    expect(saved?.archived).toBeUndefined();
  });

  it('enforce: an unknown field refuses the whole write and nothing changes', async () => {
    mode('enforce');
    const date = nextDate();
    const studentId = randomUUID();
    await record(date, studentId).expect(201);

    const res = await patch(date, studentId, { status: 'late', archived: true }).expect(400);
    expect(res.body).toMatchObject({ code: 'UNKNOWN_FIELDS', meta: { fields: [{ field: 'archived' }] } });
    expect(await read(date, studentId)).toMatchObject({ status: 'absent', version: 1 });

    const bulk = await http().post('/academics/attendance/bulk').send({
      date, schoolId, records: [{ studentId: randomUUID(), status: 'present', reason: 'x' }],
    }).expect(400);
    expect(bulk.body.meta.fields).toEqual([{ field: 'records[0].reason', message: 'Not a writable field' }]);
  });
});
