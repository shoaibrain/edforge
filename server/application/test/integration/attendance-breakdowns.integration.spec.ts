/**
 * ACAD-7.B07 (#1247.6): the overview's grade and weekday breakdowns over
 * DynamoDB Local. 600 enrolled students (two pages of the year's
 * associations, two pages of each date's records): every student counts in
 * their own grade, each rate is attended ÷ recorded, and a holiday's stray
 * records are not counted.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { AttendanceService } from '../../microservices/academics/src/attendance/attendance.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { SchoolCalendarService } from '../../microservices/academics/src/common/services/school-calendar.service';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createSchoolAttendanceEntity } from '../../microservices/academics/src/common/entities/school-attendance.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('attendance breakdowns (DynamoDB Local, ACAD-7.B07)', () => {
  const table = uniqueTableName('attendance-breakdowns');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const yearId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'principal', jwtToken: 'jwt', email: '', role: 'Principal' } as any;
  let svc: any;

  const putAll = async (items: Record<string, unknown>[]) => {
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    await putAll(Array.from({ length: 600 }, (_, n) => createEnrollmentEntity(tenantId, randomUUID(), id(n), schoolId, yearId, {
      gradeLevel: n < 300 ? '1' : 'UKG', status: 'enrolled', entryDate: '2026-04-14', enrollmentDate: '2026-04-14', startDate: '2026-04-14',
      createdAt: 'x', updatedAt: 'x', createdBy: 's', updatedBy: 's', version: 1,
    } as any) as unknown as Record<string, unknown>));
    const rec = (n: number, date: string, status: string) => createSchoolAttendanceEntity(tenantId, randomUUID(), id(n), schoolId, date, {
      status, academicYearId: yearId, createdAt: 'x', updatedAt: 'x', createdBy: 's', updatedBy: 's', version: 1,
    } as any) as unknown as Record<string, unknown>;
    // Monday 16 and Wednesday 18 Nov: grade 1 all present, UKG absent on Monday; Tuesday 17 is a holiday with stray records.
    await putAll([
      ...Array.from({ length: 600 }, (_, n) => rec(n, '2026-11-16', n < 300 ? 'present' : 'absent')),
      ...Array.from({ length: 600 }, (_, n) => rec(n, '2026-11-18', 'present')),
      ...Array.from({ length: 600 }, (_, n) => rec(n, '2026-11-17', 'absent')),
    ]);
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const calendar = new SchoolCalendarService({
      getAcademicYear: async () => ({ yearId, startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true }),
      getCurrentAcademicYear: async () => null,
      getSchoolConfiguration: async () => ({ schoolDays: [0, 1, 2, 3, 4, 5] }),
      listCalendarDates: async () => ({ items: [{ date: '2026-11-17', isInstructionalDay: false, isHoliday: true, isWeekend: false }], hasMore: false }),
    } as any, { getArchetype: async () => 'PABSON' } as any);
    const scope = { resolveScope: async () => ({ type: 'school' }), filterByStudentScope: (_s: unknown, rows: unknown[]) => rows } as any;
    svc = new AttendanceService(ddb, {} as any, {} as any, scope, undefined, calendar);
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

  it('by grade and by weekday over the window, attended ÷ recorded, holiday excluded', async () => {
    const out = await svc.breakdowns(client, schoolId, yearId, '2026-11-15', '2026-11-20', ctx);
    expect(out.byGrade).toEqual([
      { gradeLevel: '1', students: 300, attended: 600, recorded: 600, rate: 100 },
      { gradeLevel: 'UKG', students: 300, attended: 300, recorded: 600, rate: 50 },
    ]);
    expect(out.byWeekday.map((w: any) => [w.weekday, w.days, w.recorded, w.rate])).toEqual([
      [0, 1, 0, null], [1, 1, 600, 50], [2, 0, 0, null], [3, 1, 600, 100], [4, 1, 0, null], [5, 1, 0, null],
    ]);
  });
});
