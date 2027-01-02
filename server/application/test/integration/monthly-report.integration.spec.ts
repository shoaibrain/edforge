/**
 * ACAD-7.B06 (#1250): the monthly report by school-calendar month over
 * DynamoDB Local. Kartik 2083 runs 2026-10-18 to 2026-11-16, across two
 * Gregorian months; 700 students fill more than one page per date. Records
 * outside the BS month are not counted, and every student's day is.
 * ACAD-7.B02: the denominator is the calendar's instructional days from each
 * student's entry date; a test record has no row; a register classroom that
 * recorded nobody on a school day is listed.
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
    await putAll(Array.from({ length: 700 }, (_, n) => {
      const entryDate = n === 5 ? '2026-11-01' : '2026-04-14';
      return createEnrollmentEntity(tenantId, randomUUID(), id(n), schoolId, yearId, {
        gradeLevel: n % 2 ? 'LKG' : '5', status: 'enrolled', entryDate, enrollmentDate: entryDate, startDate: entryDate,
        ...(n === 6 && { isTestRecord: true }),
        createdAt: 'x', updatedAt: 'x', createdBy: 's', updatedBy: 's', version: 1,
      } as any) as unknown as Record<string, unknown>;
    }));
    // Reporting IDs for even students (ACAD-7.B03).
    await putAll(Array.from({ length: 350 }, (_, k) => ({
      tenantId, entityKey: `STUDENT#${id(2 * k)}`, entityType: 'STUDENT', studentId: id(2 * k), emisStudentId: `EMIS-${2 * k}`,
    })));
    // One register classroom with students, recorded on every school day of Kartik but 2026-11-10.
    const sectionId = 'cccccccc-0000-4000-8000-000000000001';
    await putAll([
      { tenantId, entityKey: `SECTION#${schoolId}#${sectionId}`, entityType: 'SECTION', sectionId, courseId: 'course-1', schoolId, academicYearId: yearId, isActive: true,
        currentEnrollment: 30, classPeriodId: 'dddddddd-0000-4000-8000-000000000001', gsi1pk: `TENANT#${tenantId}#SCHOOL#${schoolId}`, gsi1sk: `SECTION#${sectionId}` },
      ...Array.from({ length: 30 }, (_, n) => {
        const date = new Date(Date.parse('2026-10-18T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
        return { date, weekday: new Date(`${date}T00:00:00Z`).getUTCDay() };
      }).filter((d) => d.weekday !== 6 && d.date !== '2026-11-10').map(({ date }) => ({
        tenantId, entityKey: `SEC_ATTEND#${date}#${sectionId}#${id(0)}`, entityType: 'SECTION_ATTENDANCE', sectionId, studentId: id(0), schoolId, date,
        gsi3pk: `TENANT#${tenantId}#SCHOOL#${schoolId}#DATE#${date}`, gsi3sk: `SEC_ATTEND#${sectionId}#${id(0)}`,
      })),
    ]);
    // Inside Kartik: 2026-10-18 (its first day) and 2026-11-16 (its last); outside: 10-16 and 11-16.
    // 2026-10-24 is a Saturday inside the month, off the Sun–Fri school week.
    const inside = ['2026-10-18', '2026-10-24', '2026-11-16'];
    await putAll(inside.flatMap((date) => Array.from({ length: 700 }, (_, n) => day(n, date, n === 3 && date === '2026-11-16' ? 'absent' : 'present'))));
    await putAll(['2026-10-17', '2026-11-17'].flatMap((date) => Array.from({ length: 50 }, (_, n) => day(n, date, 'absent'))));

    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const calendar = new SchoolCalendarService({
      getAcademicYear: async () => ({ yearId, startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true }),
      getCurrentAcademicYear: async () => null,
      getSchoolConfiguration: async () => ({ schoolDays: [0, 1, 2, 3, 4, 5] }),
      listCalendarDates: async () => ({ items: [], hasMore: false }),
    } as any, { getArchetype: async () => 'PABSON' } as any);
    const scope = { resolveScope: async () => ({ type: 'school' }), isSectionInScope: () => true, filterByStudentScope: (_s: unknown, rows: unknown[]) => rows } as any;
    report = new MonthlyReportService(ddb, scope, calendar, { getArchetype: async () => 'PABSON' } as any, { getSchool: async () => ({ emisSchoolCode: '600123' }), getTenantTimezone: async () => 'Asia/Kathmandu' } as any);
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
    expect(out).toMatchObject({ calendarSystem: 'bikram_sambat', calendarMonth: '2083-07', startDate: '2026-10-18', endDate: '2026-11-16', rowCount: 699 });
    const three = out.rows.find((r) => r.studentId === id(3));
    // The month's first and last days count. #1675: 2026-10-24 is a Saturday, off the school week, so its records are off-calendar anomalies, not counts.
    expect(three).toMatchObject({
      studentId: id(3), studentName: 'Student 3', gradeLevel: 'LKG', presentDays: 1, absentDays: 1, excusedDays: 0, totalSchoolDays: 2, schoolDays: 26,
      reportingId: '', reportingGradeLevel: 'PPC', attendedDays: 1, iemisAttendanceDays: 1, expectedRate: 3.8, markedRate: 50, coveragePct: 7.7,
    });
    expect(out).toMatchObject({ complete: false, anomalies: { offCalendarRecords: 698, orphanRecords: 0, outOfSpanRecords: 2 } });
    expect(out.rows.find((r) => r.studentId === id(4))).toMatchObject({ reportingId: 'EMIS-4', gradeLevel: '5', reportingGradeLevel: '5' });
    // 699 rows: the 350 odd students have no reporting ID (student 6, even, is the test record and has no row).
    expect(out).toMatchObject({ reportingIdMissingCount: 350, reportingGradeUnmappedCount: 0 });
    // ACAD-7.B04: the PABSON return, one line per row plus the header.
    const auto = await report.report(schoolId, { academicYearId: yearId, calendarMonth: '2083-07', format: 'auto' }, ctx);
    const lines = auto.file!.content.trimEnd().split('\r\n');
    expect(auto.file!.templateId).toBe('IEMIS_NPL_MONTHLY_ATTENDANCE');
    expect(lines).toHaveLength(700);
    expect(lines).toContain(`600123,2083-07,EMIS-4,Student 4,5,2,0,26`);
    expect(out.rows.filter((r) => r.totalSchoolDays !== 2).map((r) => r.studentId)).toEqual([id(5)]);
  });

  it('ACAD-7.B02: calendar school days from the entry date, no test record, and the classroom day that was not recorded', async () => {
    const out = await report.report(schoolId, { academicYearId: yearId, calendarMonth: '2083-07' }, ctx);
    // Kartik 2083: 30 days, 4 Saturdays off in a Sun–Fri week.
    expect(out).toMatchObject({ schoolDays: 26, throughDate: '2026-11-16', excludedTestRecords: 1 });
    expect(out.rows.find((r) => r.studentId === id(5))?.schoolDays).toBe(14);
    expect(out.rows.find((r) => r.studentId === id(6))).toBeUndefined();
    expect(out.missingClassroomDays).toEqual([{ date: '2026-11-10', sectionIds: ['cccccccc-0000-4000-8000-000000000001'] }]);
  });

  it('ACAD-7.B05: each format=auto download is logged and listed across pages, newest first', async () => {
    await putAll(Array.from({ length: 520 }, (_, n) => ({
      tenantId, entityKey: `MONTHLY_REPORT_DOWNLOAD#${schoolId}#${yearId}#2026-05-01T00:00:${String(n % 60).padStart(2, '0')}.${String(n).padStart(3, '0')}Z#${n}`,
      entityType: 'MONTHLY_REPORT_DOWNLOAD', downloadId: `old-${n}`, calendarMonth: '2083-01', templateId: 'IEMIS_NPL_MONTHLY_ATTENDANCE',
      downloadedAt: `2026-05-01T00:00:${String(n % 60).padStart(2, '0')}.${String(n).padStart(3, '0')}Z`, downloadedBy: 'someone',
    })));
    await report.report(schoolId, { academicYearId: yearId, calendarMonth: '2083-07', format: 'auto' }, { ...ctx, username: 'principal-1' });
    const log = await report.downloads(schoolId, yearId, ctx);
    expect(log.items.length).toBeGreaterThanOrEqual(522);
    expect(log.items[0]).toMatchObject({ calendarMonth: '2083-07', downloadedBy: 'principal', downloadedByName: 'principal-1', templateId: 'IEMIS_NPL_MONTHLY_ATTENDANCE' });
    expect(log.latestByMonth['2083-07'].downloadId).toBe(log.items[0].downloadId);
    expect(log.latestByMonth['2083-01'].calendarMonth).toBe('2083-01');
    expect((await report.downloads(schoolId, randomUUID(), ctx)).items).toEqual([]);
  });

  it('an earlier month lists every member, with its own denominator', async () => {
    const out = await report.report(schoolId, { academicYearId: yearId, calendarMonth: '2083-06' }, ctx);
    // #1670: student 5 joins in Kartik, so a stray Ashwin record (2026-10-17) is out of span: an anomaly, never a row.
    expect(out.rows.filter((r) => [id(5), id(6)].includes(r.studentId))).toEqual([]);
    expect(out.anomalies?.items).toContainEqual({ studentId: id(5), kind: 'out_of_span', dates: ['2026-10-17'] });
    expect(out.rowCount).toBe(698);
    expect(out.rows.every((r) => r.schoolDays === out.schoolDays)).toBe(true);
  });
});
