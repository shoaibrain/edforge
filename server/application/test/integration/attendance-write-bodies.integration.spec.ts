/**
 * ATT-S1.04 (#1739): the direct school-day attendance writes (POST, POST bulk,
 * PATCH) are retired. Over the real routes and DynamoDB Local, each answers
 * 410 and names section attendance, and nothing is written or changed.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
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

  const date = '2026-10-01';
  const read = async (studentId: string) =>
    ddb.getItem<Record<string, unknown>>(client, tenantId, `SCH_ATTEND#${date}#${studentId}`, true);
  const http = () => request(app.getHttpServer());
  const retired = { code: 'ATTENDANCE_DIRECT_WRITE_RETIRED' };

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

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('POST answers 410 and writes nothing', async () => {
    const studentId = randomUUID();
    const res = await http().post('/academics/attendance').send({ studentId, schoolId, date, status: 'absent' }).expect(410);
    expect(res.body).toMatchObject(retired);
    expect(await read(studentId)).toBeFalsy();
  });

  it('POST bulk answers 410 and writes nothing', async () => {
    const studentId = randomUUID();
    const res = await http().post('/academics/attendance/bulk')
      .send({ date, schoolId, records: [{ studentId, status: 'present' }] }).expect(410);
    expect(res.body).toMatchObject(retired);
    expect(await read(studentId)).toBeFalsy();
  });

  it('PATCH answers 410 and leaves the saved row as it was', async () => {
    const studentId = randomUUID();
    const row = { tenantId, entityKey: `SCH_ATTEND#${date}#${studentId}`, studentId, schoolId, date, status: 'absent', version: 1 };
    await client.send(new PutCommand({ TableName: table, Item: row }));
    const res = await http().patch(`/academics/attendance/${date}/${studentId}`).query({ schoolId })
      .send({ status: 'late', expectedVersion: 1 }).expect(410);
    expect(res.body).toMatchObject(retired);
    expect(await read(studentId)).toEqual(row);
  });
});
