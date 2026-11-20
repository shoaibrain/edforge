/**
 * ACAD-7.B06 (#1250): the monthly report by school-calendar month over
 * DynamoDB Local. Kartik 2083 runs 2026-10-17 to 2026-11-15, across two
 * Gregorian months; 700 students fill more than one page per date. Records
 * outside the BS month are not counted, and every student's day is.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { MonthlyReportService } from '../../microservices/academics/src/attendance/monthly-report.service';
import { SchoolCalendarService } from '../../microservices/academics/src/common/services/school-calendar.service';
import { createSchoolAttendanceEntity } from '../../microservices/academics/src/common/entities/school-attendance.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

const id = (n: number, prefix = 'aaaaaaaa') => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('monthly report by school-calendar month (DynamoDB Local, ACAD-7.B06)', () => {
  const table = uniqueTableName('monthly-report');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const yearId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'principal', jwtToken: 'jwt' } as any;
  let report: MonthlyReportService;

  const putAll = async (items: Record<string, unknown>[]) => {
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
  };
  const day = (n: number, date: string, status: string) => createSchoolAttendanceEntity(tenantId, randomUUID(), id(n), schoolId, date, {
    status, academicYearId: yearId, studentName: `Student ${n}`, createdAt: 'x', updatedAt: 'x', createdBy: 's', updatedBy: 's', version: 1,
  } as any) as unknown as Record<string, unknown>;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    await putAll(Array.from({ length: 700 }, (_, n) => createEnrollmentEntity(tenantId, randomUUID(), id(n), schoolId, yearId, {
      gradeLevel: n % 2 ? 'LKG' : '5', status: 'enrolled', entryDate: '2026-04-14', enrollmentDate: '2026-04-14', startDate: '2026-04-14',
      createdAt: 'x', updatedAt: 'x', createdBy: 's', updatedBy: 's', version: 1,
    } as any) as unknown as Record<string, unknown>));
    // Inside Kartik: 2026-10-17 (its first day) and 2026-11-15 (its last); outside: 10-16 and 11-16.
    const inside = ['2026-10-17', '2026-11-15'];
    await putAll(inside.flatMap((date) => Array.from({ length: 700 }, (_, n) => day(n, date, n === 3 && date === '2026-11-15' ? 'absent' : 'present'))));
    await putAll(['2026-10-16', '2026-11-16'].flatMap((date) => Array.from({ length: 50 }, (_, n) => day(n, date, 'absent'))));

    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const calendar = new SchoolCalendarService({
      getAcademicYear: async () => ({ yearId, startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true }),
      getCurrentAcademicYear: async () => null,
      getSchoolConfiguration: async () => ({ schoolDays: [0, 1, 2, 3, 4, 5] }),
      listCalendarDates: async () => ({ items: [], hasMore: false }),
    } as any, { getArchetype: async () => 'PABSON' } as any);
    const scope = { resolveScope: async () => ({ type: 'school' }), filterByStudentScope: (_s: unknown, rows: unknown[]) => rows } as any;
    report = new MonthlyReportService(ddb, scope, calendar);
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('counts exactly the BS month, every page of every date, with the school grade', async () => {
    const out = await report.report(schoolId, { academicYearId: yearId, calendarMonth: '2083-07' }, ctx);
    expect(out).toMatchObject({ calendarSystem: 'bikram_sambat', calendarMonth: '2083-07', startDate: '2026-10-17', endDate: '2026-11-15', rowCount: 700 });
    const three = out.rows.find((r) => r.studentId === id(3));
    expect(three).toEqual({ studentId: id(3), studentName: 'Student 3', gradeLevel: 'LKG', presentDays: 1, absentDays: 1, excusedDays: 0, totalSchoolDays: 2 });
    expect(out.rows.every((r) => r.totalSchoolDays === 2)).toBe(true);
  });

  it('an empty Gregorian-adjacent month has no rows', async () => {
    const out = await report.report(schoolId, { academicYearId: yearId, calendarMonth: '2083-09' }, ctx);
    expect(out.rowCount).toBe(0);
  });
});
