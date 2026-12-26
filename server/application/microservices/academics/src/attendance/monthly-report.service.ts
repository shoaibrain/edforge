import { BadRequestException, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { decodeKey, queryEveryPage, academicFlagOn, localIsoDate } from '@app/common-utils';
import {
  classifyAttendanceRecords,
  expectedDatesFor,
  getArchetypeDefaults,
  iemisWholeDays,
  membersInWindow,
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  resolveAttendanceMembership,
  studentAttendanceMetrics,
  sumAttendanceMetrics,
  type AttendanceCountingPolicy,
  type IemisAttendanceExportResponseDto,
  type MonthlyAttendanceAnomaliesDto,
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
import { AttendancePolicyResolverService } from './attendance-policy-resolver.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import { countedStatus, markHalfDays } from './counted-day';
import { drainSectionAttendanceForDate } from '../common/services/section-attendance-granular.util';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { SCHOOL_DAY_FIELDS, type SchoolAttendance } from '../common/entities/school-attendance.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { sectionOpenOn } from '../common/section-operational';
import type { SchoolCalendarDay } from '@aibrains/shared-types';
import { openSchoolDays } from '../common/services/attendance-day-sheet';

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
    @Optional() private readonly policyResolver?: AttendancePolicyResolverService,
  ) {}

  async report(
    schoolId: string,
    query: { academicYearId?: string; calendarMonth: string; format?: 'json' | 'auto' },
    context: RequestContext,
  ): Promise<MonthlyAttendanceReportResponseDto> {
    if (!query.calendarMonth) throw new BadRequestException({ code: 'INVALID_CALENDAR_MONTH', message: 'calendarMonth is required (YYYY-MM in the school calendar).', meta: {} });
    const p = await this.project(schoolId, { academicYearId: query.academicYearId, calendarMonth: query.calendarMonth }, context, true);
    const archetype = query.format === 'auto'
      ? await this.fileArchetype(context.tenantId)
      : await resolveArchetypeOrDegrade(this.tenantMetadataReader, context.tenantId, this.logger, 'monthly report uses the generic layout without a reporting grade');
    const projectsGrades = reportsToBody(archetype);
    const rows = p.rows.map((r) => ({ ...r, ...(projectsGrades && { reportingGradeLevel: schoolGradeToCanonical(r.gradeLevel) }) }));
    this.logger.log(`monthly report school=${schoolId} month=${query.calendarMonth} rows=${rows.length} records=${p.recordCount} complete=${p.complete}`);
    const file = query.format === 'auto' ? await this.file(schoolId, archetype, query.calendarMonth, rows, context) : undefined;
    if (file) await this.logDownload(p.client, context, schoolId, p.calendar.academicYearId, query.calendarMonth, file.templateId);
    return {
      schoolId,
      academicYearId: p.calendar.academicYearId,
      calendarSystem: p.calendar.calendarSystem,
      calendarMonth: query.calendarMonth,
      startDate: p.calendar.startDate,
      endDate: p.calendar.endDate,
      generatedAt: new Date().toISOString(),
      throughDate: p.throughDate,
      schoolDays: p.schoolDays,
      missingClassroomDays: p.missingClassroomDays,
      excludedTestRecords: p.excludedTestRecords,
      reportingIdMissingCount: rows.filter((r) => !r.reportingId).length,
      reportingGradeUnmappedCount: rows.filter((r) => r.reportingGradeLevel === '').length,
      rowCount: rows.length,
      rows,
      totals: p.totals,
      anomalies: p.anomalies,
      complete: p.complete,
      ...(file && { file }),
    };
  }

  /**
   * #1675: the legacy IEMIS export (Gregorian `yearMonth`) on the same
   * projection as the monthly report: one membership (#1670), one metric
   * library (#1673). `presentDays` is the IEMIS whole-day count (half up);
   * nothing is persisted.
   */
  async iemisExport(schoolId: string, yearMonth: string, academicYearId: string | undefined, context: RequestContext): Promise<IemisAttendanceExportResponseDto> {
    const [y, m] = yearMonth.split('-').map(Number);
    const to = `${yearMonth}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
    // A filed return: no official rule for a half day, so it counts as the yearly Flash II does.
    const p = await this.project(schoolId, { academicYearId, from: `${yearMonth}-01`, to }, context, false, false);
    const rows = p.rows.map((r) => ({
      studentId: r.studentId,
      ...(r.studentName && { studentName: r.studentName }),
      ...(r.gradeLevel && { gradeLevel: r.gradeLevel }),
      presentDays: r.iemisAttendanceDays,
      absentDays: r.absentDays,
      excusedDays: r.excusedDays,
      totalSchoolDays: r.totalSchoolDays,
      schoolDays: r.schoolDays,
      attendedDays: r.attendedDays,
      expectedRate: r.expectedRate,
      coveragePct: r.coveragePct,
    }));
    return { schoolId, yearMonth, generatedAt: new Date().toISOString(), rowCount: rows.length, rows, totals: p.totals, anomalies: p.anomalies, complete: p.complete };
  }

  /**
   * The month's one projection. Members: valid spans overlapping the window,
   * test records out (the student's own flag or the association's). Counts:
   * in-span records on the member's expected school days only. Everything
   * else is an anomaly, counted and listed, never a row's denominator.
   */
  private async project(
    schoolId: string,
    window: { academicYearId?: string; calendarMonth?: string; from?: string; to?: string },
    context: RequestContext,
    withMissingClassrooms: boolean,
    weighHalfDays = true,
  ) {
    const [calendar, timeZone, policy] = await Promise.all([
      this.schoolCalendar.range(schoolId, window, context),
      this.identityClient.getTenantTimezone({ userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId } as RequestContext),
      this.countingPolicy(schoolId, context),
    ]);
    const today = localIsoDate(timeZone);
    const throughDate = calendar.endDate < today ? calendar.endDate : today;
    const instructional = calendar.days.filter((d) => d.date <= throughDate && d.isInstructionalDay);
    const instructionalDates = instructional.map((d) => d.date);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [enrollments, allRecords, scope] = await Promise.all([
      this.yearEnrollments(client, context, schoolId, calendar.academicYearId),
      this.schoolDayRecords(client, context, schoolId, calendar.days.map((d) => d.date)),
      this.dataScopeService.resolveScope(context.userId, schoolId, context),
    ]);
    const missingClassroomDays = withMissingClassrooms
      ? await this.missingClassroomDays(client, context, schoolId, calendar.academicYearId, instructional, calendar.schoolWeek, scope)
      : [];
    const ofYear = allRecords.filter((r) => !r.academicYearId || r.academicYearId === calendar.academicYearId);
    const records = weighHalfDays ? await this.withHalfDays(client, context, schoolId, ofYear) : ofYear;
    const students = await this.students(client, context.tenantId, [...new Set([...enrollments.map((e) => e.studentId), ...records.map((r) => r.studentId)])]);
    const membership = resolveAttendanceMembership(enrollments, {
      testStudentIds: [...students.values()].filter((s) => s.isTestRecord).map((s) => s.studentId),
    });
    const classified = classifyAttendanceRecords(records, membership);
    const members = membersInWindow(membership, { from: calendar.startDate, to: calendar.endDate });
    const byStudent = new Map<string, SchoolAttendance[]>();
    for (const r of classified.inSpan) byStudent.set(r.studentId, [...(byStudent.get(r.studentId) ?? []), r]);

    const offCalendar = new Map<string, string[]>();
    const built = members.map((m) => {
      const own = byStudent.get(m.studentId) ?? [];
      const dates = expectedDatesFor(instructionalDates, m.spans);
      const metrics = studentAttendanceMetrics(
        dates, own.map((r) => ({ date: r.date, status: weighHalfDays ? countedStatus(r) : r.status })), policy,
      );
      // The IEMIS whole-day figure reads the row's status only, like Flash II.
      const filedDays = studentAttendanceMetrics(dates, own, policy).attendedDays;
      if (metrics.offCalendarRecords) {
        const expected = new Set(expectedDatesFor(instructionalDates, m.spans));
        offCalendar.set(m.studentId, own.filter((r) => !expected.has(r.date)).map((r) => r.date).sort());
      }
      const studentName = own.find((r) => r.studentName)?.studentName ?? m.studentName;
      return {
        metrics,
        row: {
          studentId: m.studentId,
          ...(studentName && { studentName }),
          ...(m.gradeLevel && { gradeLevel: m.gradeLevel }),
          presentDays: metrics.presentDays,
          absentDays: metrics.absentDays,
          excusedDays: metrics.excusedDays,
          totalSchoolDays: metrics.recordedDays,
          schoolDays: metrics.expectedDays,
          reportingId: students.get(m.studentId)?.emisStudentId ?? '',
          halfDays: metrics.halfDays,
          attendedDays: metrics.attendedDays,
          iemisAttendanceDays: iemisWholeDays(filedDays),
          expectedRate: metrics.expectedRate,
          markedRate: metrics.markedRate,
          coveragePct: metrics.coveragePct,
        },
      };
    });
    const scoped = this.dataScopeService.filterByStudentScope(scope, built.map((b) => ({ studentId: b.row.studentId, b })));
    const sum = sumAttendanceMetrics(scoped.map((s) => s.b.metrics));
    const rows = scoped.map((s) => s.b.row);

    const datesOf = (rs: Array<{ studentId: string; date: string }>) => {
      const out = new Map<string, string[]>();
      for (const r of rs) out.set(r.studentId, [...(out.get(r.studentId) ?? []), r.date]);
      return out;
    };
    const items: MonthlyAttendanceAnomaliesDto['items'] = [];
    const push = (kind: MonthlyAttendanceAnomaliesDto['items'][number]['kind'], m: Map<string, string[]>) => {
      for (const [studentId, dates] of m) items.push({ studentId, kind, dates: [...dates].sort() });
    };
    const { pendingStudentIds: pending, undatedExitStudentIds: undated } = membership;
    push('orphan', datesOf(classified.orphan.filter((r) => !pending.has(r.studentId) && !undated.has(r.studentId))));
    push('out_of_span', datesOf(classified.outOfSpan));
    push('off_calendar', offCalendar);
    push('pending', datesOf(classified.orphan.filter((r) => pending.has(r.studentId))));
    push('undated_exit', datesOf(classified.orphan.filter((r) => undated.has(r.studentId))));
    const scopedItems = this.dataScopeService.filterByStudentScope(scope, items);
    const count = (kind: string) => scopedItems.filter((i) => i.kind === kind).reduce((n, i) => n + Math.max(1, i.dates.length), 0);
    const anomalies: MonthlyAttendanceAnomaliesDto = {
      orphanRecords: count('orphan'),
      outOfSpanRecords: count('out_of_span'),
      offCalendarRecords: count('off_calendar'),
      pendingStudents: scopedItems.filter((i) => i.kind === 'pending').length,
      undatedExitStudents: scopedItems.filter((i) => i.kind === 'undated_exit').length,
      items: scopedItems,
    };
    const testSeen = new Set([...classified.test.map((r) => r.studentId), ...enrollments.filter((e) => membership.testStudentIds.has(e.studentId)).map((e) => e.studentId)]);
    return {
      client,
      calendar,
      throughDate,
      schoolDays: instructional.length,
      missingClassroomDays,
      excludedTestRecords: testSeen.size,
      recordCount: records.length,
      rows,
      totals: {
        schoolDays: sum.expectedDays,
        totalSchoolDays: sum.recordedDays,
        attendedDays: sum.attendedDays,
        iemisAttendanceDays: rows.reduce((n, r) => n + r.iemisAttendanceDays, 0),
        expectedRate: sum.expectedRate,
        markedRate: sum.markedRate,
        coveragePct: sum.coveragePct,
      },
      anomalies,
      complete: scopedItems.length === 0,
    };
  }

  private async countingPolicy(schoolId: string, context: RequestContext): Promise<AttendanceCountingPolicy> {
    if (!this.policyResolver) return PLATFORM_ATTENDANCE_COUNTING_POLICY;
    try {
      return (await this.policyResolver.resolveEffectivePolicy(schoolId, context)).countingPolicy;
    } catch (err) {
      this.logger.error(`monthly report: counting policy unreadable for ${schoolId}: ${(err as Error).message}`);
      throw new ServiceUnavailableException({ code: 'ATTENDANCE_POLICY_UNAVAILABLE', message: 'The school\'s attendance counting policy could not be read. Retry.', meta: {} });
    }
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

  /** The students, for the canonical test flag and the reporting (EMIS) ID. */
  private async students(client: DynamoDBDocumentClient, tenantId: string, studentIds: string[]): Promise<Map<string, Student>> {
    if (studentIds.length === 0) return new Map();
    const students = await this.dynamoDBClient.batchGetItems<Student>(client, studentIds.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.student(id) })));
    return new Map(students.map((s) => [s.studentId, s]));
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

  /** Days saved before `halfDay` was recorded get it from that date's classroom marks. */
  private async withHalfDays(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, records: SchoolAttendance[]): Promise<SchoolAttendance[]> {
    const dates = [...new Set(records
      .filter((r) => r.status === 'present' && r.halfDay === undefined && r.derivedFrom === 'section_attendance')
      .map((r) => r.date))];
    const marks: Array<{ date: string; studentId: string; status: string }> = [];
    for (let i = 0; i < dates.length; i += DATE_READ_BATCH) {
      const batch = await Promise.all(dates.slice(i, i + DATE_READ_BATCH).map((date) =>
        drainSectionAttendanceForDate(this.dynamoDBClient, client, context.tenantId, schoolId, date, this.logger)));
      marks.push(...batch.flat());
    }
    return markHalfDays(records, marks);
  }

  private async schoolDayRecords(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, dates: string[]): Promise<SchoolAttendance[]> {
    const out: SchoolAttendance[] = [];
    const unreadable: string[] = [];
    const readDay = await openSchoolDays({
      tableName: () => this.dynamoDBClient.getTableName(),
      client, context, schoolId, dates, logger: this.logger,
      readRows: async (date) => {
        const rows = await queryEveryPage<SchoolAttendance>(async (startKey, limit) => {
          const page = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
            client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SCH_ATTEND#', 'begins_with',
            undefined, undefined, undefined, limit, true, startKey, SCHOOL_DAY_FIELDS,
          );
          return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
        });
        return rows.map((r) => (r.date ? r : { ...r, date }));
      },
    });
    for (let i = 0; i < dates.length; i += DATE_READ_BATCH) {
      const batch = await Promise.all(dates.slice(i, i + DATE_READ_BATCH).map(async (date) => {
        try {
          return await readDay(date);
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
