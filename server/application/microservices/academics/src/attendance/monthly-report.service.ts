import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { decodeKey, queryEveryPage, academicFlagOn, localIsoDate } from '@app/common-utils';
import {
  getArchetypeDefaults,
  monthlyAttendanceTemplateFor,
  renderMonthlyAttendanceCsv,
  schoolGradeToCanonical,
  type MonthlyAttendanceReportResponseDto,
  type MonthlyAttendanceReportRowDto,
  type MonthlyReportDownloadDto,
  type MonthlyReportDownloadsResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { meetsOn, registerDue } from '../common/school-calendar';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { SchoolAttendance } from '../common/entities/school-attendance.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { sectionOpenOn } from '../common/section-operational';
import type { SchoolCalendarDay } from '@aibrains/shared-types';

const DATE_READ_BATCH = 10;

/**
 * ACAD-7.B06 (#1250) — the monthly attendance report by the school's own
 * calendar month, under a route that names no reporting body. A read: the
 * month's school-day records and the year's enrollments, every page; a date
 * that cannot be read fails the report instead of shortening it.
 *
 * ACAD-7.B02 (#1250.2) — every student who belonged to the school during the
 * month has a row, and `schoolDays` is the calendar's instructional days from
 * their entry date to their exit date (through today for the current month),
 * not the days someone recorded. Test records (ACAD-5.B07) are left out.
 * `missingClassroomDays` lists the classrooms due to register (POL-A5, see
 * registerDue) that recorded nobody on an instructional day.
 *
 * ACAD-7.B03 (#1250.3) — each row carries the student's reporting ID (blank
 * when missing, counted) and, when the archetype reports to a body, that
 * body's grade beside the school's own (schoolGradeToCanonical, applied only
 * here at the reporting boundary).
 *
 * ACAD-7.B04 (#1250.4) — `format=auto` adds the return in the template of the
 * school's archetype (monthlyAttendanceTemplateFor); the caller never names a
 * reporting body.
 *
 * ACAD-7.B05 (#1250.5) — each `format=auto` download is logged (who, which
 * month, when) before the file is returned; a log that cannot be written
 * fails the download rather than leave it unrecorded.
 */
@Injectable()
export class MonthlyReportService {
  private readonly logger = new Logger(MonthlyReportService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly schoolCalendar: SchoolCalendarService,
    private readonly tenantMetadataReader: TenantMetadataReaderService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async report(
    schoolId: string,
    query: { academicYearId?: string; calendarMonth: string; format?: 'json' | 'auto' },
    context: RequestContext,
  ): Promise<MonthlyAttendanceReportResponseDto> {
    if (!query.calendarMonth) throw new BadRequestException({ code: 'INVALID_CALENDAR_MONTH', message: 'calendarMonth is required (YYYY-MM in the school calendar).', meta: {} });
    const [calendar, timeZone] = await Promise.all([
      this.schoolCalendar.range(schoolId, { academicYearId: query.academicYearId, calendarMonth: query.calendarMonth }, context),
      this.identityClient.getTenantTimezone({ userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId } as RequestContext),
    ]);
    const today = localIsoDate(timeZone);
    const throughDate = calendar.endDate < today ? calendar.endDate : today;
    const elapsed = calendar.days.filter((d) => d.date <= throughDate);
    const instructional = elapsed.filter((d) => d.isInstructionalDay);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [enrollments, records, scope] = await Promise.all([
      this.yearEnrollments(client, context, schoolId, calendar.academicYearId),
      this.schoolDayRecords(client, context, schoolId, calendar.days.map((d) => d.date)),
      this.dataScopeService.resolveScope(context.userId, schoolId, context),
    ]);
    const missingClassroomDays = await this.missingClassroomDays(client, context, schoolId, calendar.academicYearId, instructional, calendar.schoolWeek, scope);

    const span = (e: Enrollment) => ({
      from: (e.entryDate || e.enrollmentDate || '').slice(0, 10) || calendar.startDate,
      to: (e.exitWithdrawDate || e.withdrawalDate || '').slice(0, 10) || '9999-12-31',
    });
    const overlaps = (e: Enrollment) => span(e).from <= calendar.endDate && span(e).to >= calendar.startDate;
    const testStudents = new Set(enrollments.filter((e) => e.isTestRecord && overlaps(e)).map((e) => e.studentId));
    const grade = new Map<string, string>();
    const spans = new Map<string, Array<{ from: string; to: string }>>();
    const members = new Set<string>();
    for (const e of enrollments) {
      if (e.isTestRecord) continue;
      if (e.gradeLevel && !grade.has(e.studentId)) grade.set(e.studentId, e.gradeLevel);
      spans.set(e.studentId, [...(spans.get(e.studentId) ?? []), span(e)]);
      if (overlaps(e)) members.add(e.studentId);
    }
    type Counts = Omit<MonthlyAttendanceReportRowDto, 'reportingId' | 'reportingGradeLevel'>;
    const blank = (studentId: string): Counts => ({ studentId, presentDays: 0, absentDays: 0, excusedDays: 0, totalSchoolDays: 0, schoolDays: 0 });
    const byStudent = new Map<string, Counts>();
    for (const studentId of members) byStudent.set(studentId, blank(studentId));
    for (const e of enrollments) if (e.studentName && byStudent.has(e.studentId)) byStudent.get(e.studentId)!.studentName = e.studentName;
    for (const r of records) {
      if (r.academicYearId && r.academicYearId !== calendar.academicYearId) continue;
      if (testStudents.has(r.studentId) && !members.has(r.studentId)) continue;
      const row = byStudent.get(r.studentId) ?? blank(r.studentId);
      if (r.studentName) row.studentName = r.studentName;
      if (r.status === 'absent') row.absentDays++;
      else if (r.status === 'excused') row.excusedDays++;
      else row.presentDays++;
      row.totalSchoolDays++;
      byStudent.set(r.studentId, row);
    }
    for (const row of byStudent.values()) {
      // A recorded student with no association of this year is counted over the whole month.
      const own = spans.get(row.studentId);
      row.schoolDays = instructional.filter((d) => !own || own.some((s) => s.from <= d.date && d.date <= s.to)).length;
    }
    const scoped = this.dataScopeService.filterByStudentScope(scope, [...byStudent.values()]);
    const [reportingIds, archetype] = await Promise.all([
      this.reportingIds(client, context.tenantId, scoped.map((r) => r.studentId)),
      query.format === 'auto'
        ? this.fileArchetype(context.tenantId)
        : resolveArchetypeOrDegrade(this.tenantMetadataReader, context.tenantId, this.logger, 'monthly report uses the generic layout without a reporting grade'),
    ]);
    const projectsGrades = reportsToBody(archetype);
    const rows = scoped.map((r) => {
      const gradeLevel = grade.get(r.studentId);
      return {
        ...r,
        ...(gradeLevel && { gradeLevel }),
        reportingId: reportingIds.get(r.studentId) ?? '',
        ...(projectsGrades && { reportingGradeLevel: schoolGradeToCanonical(gradeLevel) }),
      };
    });
    this.logger.log(`monthly report school=${schoolId} month=${query.calendarMonth} rows=${rows.length} records=${records.length}`);
    const file = query.format === 'auto' ? await this.file(schoolId, archetype, query.calendarMonth, rows, context) : undefined;
    if (file) await this.logDownload(client, context, schoolId, calendar.academicYearId, query.calendarMonth, file.templateId);
    return {
      schoolId,
      academicYearId: calendar.academicYearId,
      calendarSystem: calendar.calendarSystem,
      calendarMonth: query.calendarMonth,
      startDate: calendar.startDate,
      endDate: calendar.endDate,
      generatedAt: new Date().toISOString(),
      throughDate,
      schoolDays: instructional.length,
      missingClassroomDays,
      excludedTestRecords: testStudents.size,
      reportingIdMissingCount: rows.filter((r) => !r.reportingId).length,
      reportingGradeUnmappedCount: rows.filter((r) => r.reportingGradeLevel === '').length,
      rowCount: rows.length,
      rows,
      ...(file && { file }),
    };
  }

  /**
   * Instructional days on which a classroom due to register recorded nobody.
   * Due: an active classroom of the year with students that meets that day;
   * under `acadRegisterSections` (POL-A5 recommended default) only the
   * designated register classrooms, or all when the school designated none.
   */
  private async missingClassroomDays(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
    days: SchoolCalendarDay[],
    schoolWeek: number[],
    scope: DataScope,
  ): Promise<Array<{ date: string; sectionIds: string[] }>> {
    if (days.length === 0) return [];
    const sections = (await queryEveryPage<CourseSection>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
        'entityType = :entityType AND academicYearId = :yearId',
        { ':entityType': 'SECTION', ':yearId': academicYearId }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    })).filter((s) => (s.currentEnrollment ?? 0) > 0 && this.dataScopeService.isSectionInScope(scope, s.sectionId));
    if (sections.length === 0) return [];
    const policy = await academicFlagOn('acadRegisterSections', context.tenantId);
    const recorded = await this.sectionsRecorded(client, context, schoolId, days.map((d) => d.date));
    const out: Array<{ date: string; sectionIds: string[] }> = [];
    for (const day of days) {
      const meeting = sections.filter((s) => sectionOpenOn(s, day.date)).map((s) => ({ s, meetsToday: meetsOn(s, day.date, schoolWeek, true) }));
      const due = policy
        ? registerDue(meeting.map((m) => ({ keepsDailyRegister: m.s.keepsDailyRegister, meetsToday: m.meetsToday })))
        : meeting.map((m) => m.meetsToday !== false);
      const missing = meeting.filter((m, i) => due[i] && !recorded.get(day.date)?.has(m.s.sectionId)).map((m) => m.s.sectionId).sort();
      if (missing.length) out.push({ date: day.date, sectionIds: missing });
    }
    return out;
  }

  /** The classrooms with any section attendance record, per date (every page). */
  private async sectionsRecorded(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, dates: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    const unreadable: string[] = [];
    for (let i = 0; i < dates.length; i += DATE_READ_BATCH) {
      await Promise.all(dates.slice(i, i + DATE_READ_BATCH).map(async (date) => {
        try {
          const rows = await queryEveryPage<SectionAttendance>(async (startKey, limit) => {
            const page = await this.dynamoDBClient.queryGSI<SectionAttendance>(
              client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SEC_ATTEND#', 'begins_with',
              undefined, undefined, undefined, limit, true, startKey,
            );
            return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
          });
          out.set(date, new Set(rows.map((r) => r.sectionId)));
        } catch (err) {
          this.logger.warn(`monthly report: classroom read failed for ${date}: ${(err as Error).message}`);
          unreadable.push(date);
        }
      }));
    }
    if (unreadable.length) {
      throw new ServiceUnavailableException({ code: 'MONTHLY_REPORT_INCOMPLETE', message: 'Some days of the month could not be read. Retry.', meta: { dates: unreadable.sort() } });
    }
    return out;
  }

  /** Each student's recorded reporting (EMIS) ID. */
  private async reportingIds(client: DynamoDBDocumentClient, tenantId: string, studentIds: string[]): Promise<Map<string, string>> {
    if (studentIds.length === 0) return new Map();
    const students = await this.dynamoDBClient.batchGetItems<Student>(client, studentIds.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.student(id) })));
    return new Map(students.filter((s) => s.emisStudentId).map((s) => [s.studentId, s.emisStudentId as string]));
  }

  /** The year's downloads, newest first, and the latest per month. */
  async downloads(schoolId: string, academicYearId: string, context: RequestContext): Promise<MonthlyReportDownloadsResponseDto> {
    if (!academicYearId) throw new BadRequestException({ code: 'ACADEMIC_YEAR_REQUIRED', message: 'academicYearId is required.', meta: {} });
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<MonthlyReportDownloadDto>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.query<MonthlyReportDownloadDto>(
        client, context.tenantId, downloadPrefix(schoolId, academicYearId), undefined, undefined, undefined, limit, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const items = rows
      .map(({ downloadId, calendarMonth, templateId, downloadedAt, downloadedBy, downloadedByName }) => ({
        downloadId, calendarMonth, templateId, downloadedAt, downloadedBy, ...(downloadedByName && { downloadedByName }),
      }))
      .sort((a, b) => b.downloadedAt.localeCompare(a.downloadedAt));
    const latestByMonth: Record<string, MonthlyReportDownloadDto> = {};
    for (const d of items) if (!latestByMonth[d.calendarMonth]) latestByMonth[d.calendarMonth] = d;
    return { schoolId, academicYearId, items, latestByMonth };
  }

  /** The file's layout follows the archetype, so an unreadable archetype is a 503, never the generic layout logged as the month's download. */
  private async fileArchetype(tenantId: string): Promise<string | undefined> {
    try {
      return await this.tenantMetadataReader.getArchetype(tenantId);
    } catch (e: unknown) {
      this.logger.error(`monthly report file: archetype read failed; err=${e instanceof Error ? e.message : String(e)}`);
      throw new ServiceUnavailableException({ code: 'ARCHETYPE_UNAVAILABLE', message: 'The tenant\'s reporting layout could not be read. Retry.', meta: {} });
    }
  }

  private async logDownload(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, academicYearId: string, calendarMonth: string, templateId: string) {
    const downloadId = randomUUID();
    const downloadedAt = new Date().toISOString();
    const name = context.username || context.email || undefined;
    await this.dynamoDBClient.putItem(client, {
      tenantId: context.tenantId,
      entityKey: `${downloadPrefix(schoolId, academicYearId)}${downloadedAt}#${downloadId}`,
      entityType: 'MONTHLY_REPORT_DOWNLOAD',
      schoolId, academicYearId, downloadId, calendarMonth, templateId, downloadedAt,
      downloadedBy: context.userId,
      ...(name && { downloadedByName: name }),
    }, 'attribute_not_exists(entityKey)');
  }

  private async file(schoolId: string, archetype: string | undefined, calendarMonth: string, rows: MonthlyAttendanceReportRowDto[], context: RequestContext) {
    const template = monthlyAttendanceTemplateFor(archetype);
    const needsCode = template.columns.some((c) => c.field === 'schoolReportingCode');
    const school = needsCode
      ? await this.identityClient.getSchool(schoolId, { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId } as RequestContext)
      : undefined;
    return {
      templateId: template.templateId,
      fileName: `attendance-${calendarMonth}.csv`,
      contentType: 'text/csv' as const,
      content: renderMonthlyAttendanceCsv(template, { calendarMonth, schoolReportingCode: school?.emisSchoolCode, rows }),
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

/** The archetype has a reporting body (compliance forms), so rows carry its grade. */
function reportsToBody(archetype: string | undefined): boolean {
  if (!archetype) return false;
  try {
    return getArchetypeDefaults(archetype).complianceForms.length > 0;
  } catch {
    return false;
  }
}

const downloadPrefix = (schoolId: string, academicYearId: string) => `MONTHLY_REPORT_DOWNLOAD#${schoolId}#${academicYearId}#`;
