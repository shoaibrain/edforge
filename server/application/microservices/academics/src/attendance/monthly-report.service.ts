import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { MonthlyAttendanceReportResponseDto, MonthlyAttendanceReportRowDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { SchoolAttendance } from '../common/entities/school-attendance.entity';

const DATE_READ_BATCH = 10;

/**
 * ACAD-7.B06 (#1250) — the monthly attendance report by the school's own
 * calendar month, under a route that names no reporting body. A read: the
 * month's school-day records and the year's enrollments, every page; a date
 * that cannot be read fails the report instead of shortening it.
 */
@Injectable()
export class MonthlyReportService {
  private readonly logger = new Logger(MonthlyReportService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly schoolCalendar: SchoolCalendarService,
  ) {}

  async report(
    schoolId: string,
    query: { academicYearId?: string; calendarMonth: string },
    context: RequestContext,
  ): Promise<MonthlyAttendanceReportResponseDto> {
    if (!query.calendarMonth) throw new BadRequestException({ code: 'INVALID_CALENDAR_MONTH', message: 'calendarMonth is required (YYYY-MM in the school calendar).', meta: {} });
    const calendar = await this.schoolCalendar.range(schoolId, { academicYearId: query.academicYearId, calendarMonth: query.calendarMonth }, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [enrollments, records, scope] = await Promise.all([
      this.yearEnrollments(client, context, schoolId, calendar.academicYearId),
      this.schoolDayRecords(client, context, schoolId, calendar.days.map((d) => d.date)),
      this.dataScopeService.resolveScope(context.userId, schoolId, context),
    ]);

    const grade = new Map<string, string>();
    for (const e of enrollments) if (e.gradeLevel && !grade.has(e.studentId)) grade.set(e.studentId, e.gradeLevel);
    const byStudent = new Map<string, MonthlyAttendanceReportRowDto>();
    for (const r of records) {
      if (r.academicYearId && r.academicYearId !== calendar.academicYearId) continue;
      const row = byStudent.get(r.studentId) ?? { studentId: r.studentId, presentDays: 0, absentDays: 0, excusedDays: 0, totalSchoolDays: 0 };
      if (r.studentName) row.studentName = r.studentName;
      if (r.status === 'absent') row.absentDays++;
      else if (r.status === 'excused') row.excusedDays++;
      else row.presentDays++;
      row.totalSchoolDays++;
      byStudent.set(r.studentId, row);
    }
    const rows = this.dataScopeService.filterByStudentScope(scope, [...byStudent.values()])
      .map((r) => ({ ...r, ...(grade.has(r.studentId) && { gradeLevel: grade.get(r.studentId) }) }));
    this.logger.log(`monthly report school=${schoolId} month=${query.calendarMonth} rows=${rows.length} records=${records.length}`);
    return {
      schoolId,
      academicYearId: calendar.academicYearId,
      calendarSystem: calendar.calendarSystem,
      calendarMonth: query.calendarMonth,
      startDate: calendar.startDate,
      endDate: calendar.endDate,
      generatedAt: new Date().toISOString(),
      rowCount: rows.length,
      rows,
    };
  }

  private yearEnrollments(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, academicYearId: string): Promise<Enrollment[]> {
    return queryEveryPage<Enrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<Enrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${academicYearId}#`, 'begins_with',
        undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private async schoolDayRecords(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, dates: string[]): Promise<SchoolAttendance[]> {
    const out: SchoolAttendance[] = [];
    const unreadable: string[] = [];
    for (let i = 0; i < dates.length; i += DATE_READ_BATCH) {
      const batch = await Promise.all(dates.slice(i, i + DATE_READ_BATCH).map(async (date) => {
        try {
          return await queryEveryPage<SchoolAttendance>(async (startKey, limit) => {
            const page = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
              client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SCH_ATTEND#', 'begins_with',
              undefined, undefined, undefined, limit, true, startKey,
            );
            return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
          });
        } catch (err) {
          this.logger.warn(`monthly report: school-day read failed for ${date}: ${(err as Error).message}`);
          unreadable.push(date);
          return [];
        }
      }));
      for (const items of batch) out.push(...items);
    }
    if (unreadable.length) {
      throw new ServiceUnavailableException({
        code: 'MONTHLY_REPORT_INCOMPLETE',
        message: 'Some days of the month could not be read. Retry.',
        meta: { dates: unreadable.sort() },
      });
    }
    return out;
  }
}
