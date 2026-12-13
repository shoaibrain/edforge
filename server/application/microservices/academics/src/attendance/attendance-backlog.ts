/**
 * #1628 R4B-4: the attendance backlog — for each of the last N school days
 * before today (N = the school's `attendanceBacklogDays`, default 5), the
 * classrooms that owed attendance (the `attendanceDue` rule the day's
 * completion uses) with no "attendance taken" marker.
 */
import { ServiceUnavailableException } from '@nestjs/common';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DEFAULT_ATTENDANCE_BACKLOG_DAYS, type AttendanceBacklogResponseDto, type AttendancePolicy } from '@aibrains/shared-types';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { sectionOperational } from '../common/section-operational';
import type { SectionAttendanceTaken } from '../common/entities/section-attendance-taken.entity';
import type { DataScope, DataScopeService } from '../common/services/data-scope.service';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { IdentityClientService } from '../common/services/identity-client.service';
import type { SchoolCalendarService } from '../common/services/school-calendar.service';
import { meetsOn } from '../common/school-calendar';
import { teachesOnDate } from '../sections/section-staff';
import { attendanceDue } from './attendance-due';

export interface AttendanceBacklogDeps {
  dynamoDBClient: DynamoDBClientService;
  dataScope: DataScopeService;
  identityClient: IdentityClientService;
  schoolCalendar: SchoolCalendarService;
  attendanceMode: (schoolId: string, context: RequestContext) => Promise<AttendancePolicy | undefined>;
}

/** Calendar days looked back to find the window's school days. */
const LOOKBACK_DAYS = 60;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function backlogWindow(configured: unknown): number {
  return typeof configured === 'number' && Number.isInteger(configured) && configured >= 1 && configured <= 30
    ? configured
    : DEFAULT_ATTENDANCE_BACKLOG_DAYS;
}

export async function attendanceBacklog(
  deps: AttendanceBacklogDeps,
  schoolId: string,
  opts: { teacher?: 'me'; academicYearId?: string; today?: string },
  context: RequestContext,
): Promise<AttendanceBacklogResponseDto> {
  const { dynamoDBClient: ddb, dataScope, identityClient, schoolCalendar } = deps;
  const today = opts.today ?? localIsoDate(await identityClient.getTenantTimezone(context));
  const [config, scope, staffId, mode, flagOn] = await Promise.all([
    identityClient.getSchoolConfiguration(schoolId, context).catch(() => null),
    dataScope.resolveScope(context.userId, schoolId, context),
    opts.teacher === 'me' ? identityClient.getOwnStaffId(context.userId, context).then((r) => r.staffId ?? null) : Promise.resolve(undefined),
    deps.attendanceMode(schoolId, context),
    academicFlagOn('acadRegisterSections', context.tenantId),
  ]);
  const windowDays = backlogWindow((config as { attendanceBacklogDays?: unknown } | null)?.attendanceBacklogDays);
  const empty: AttendanceBacklogResponseDto = { schoolId, view: 'backlog', windowDays, from: null, to: null, days: [], missingCount: 0 };
  if (staffId === null) return empty;

  const calendar = await schoolCalendar.range(
    schoolId,
    { academicYearId: opts.academicYearId, from: addDays(today, -LOOKBACK_DAYS), to: addDays(today, -1) },
    context,
  );
  const schoolDays = calendar.days.filter((d) => d.isInstructionalDay && d.date < today).map((d) => d.date).slice(-windowDays);
  if (schoolDays.length === 0) return empty;

  const client = await ddb.getClient(context.tenantId, context.jwtToken);
  const sections = (await queryEveryPage<CourseSection>(async (startKey, limit) => {
    const page = await ddb.queryGSI<CourseSection>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
      `entityType = :type${opts.academicYearId ? ' AND academicYearId = :year' : ''}`,
      { ':type': 'SECTION', ...(opts.academicYearId && { ':year': opts.academicYearId }) },
      undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  })).filter((s) => dataScope.isSectionInScope(scope as DataScope, s.sectionId));

  const owed: Array<{ date: string; section: CourseSection }> = [];
  for (const date of schoolDays) {
    const candidates = sections.filter((s) => sectionOperational(s) &&
      (!s.createdAt || s.createdAt.slice(0, 10) <= date) && (!staffId || teachesOnDate(s, staffId, date)));
    const flags = candidates.map((s) => ({ keepsDailyRegister: s.keepsDailyRegister, meetsToday: meetsOn(s, date, calendar.schoolWeek, true) }));
    const due = attendanceDue(flags, { isInstructionalDay: true }, flagOn, mode) ?? flags.map((f) => f.meetsToday !== false);
    candidates.forEach((section, i) => { if (due[i]) owed.push({ date, section }); });
  }

  let markers: SectionAttendanceTaken[];
  try {
    markers = await ddb.batchGetItems<SectionAttendanceTaken>(
      client,
      owed.map(({ date, section }) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.sectionAttendanceTaken(date, section.sectionId) })),
    );
  } catch (err) {
    throw new ServiceUnavailableException({ code: 'ATTENDANCE_BACKLOG_UNAVAILABLE', message: 'The attendance backlog could not be read. Retry.', meta: {} });
  }
  const taken = new Set(markers.map((m) => `${m.date}#${m.sectionId}`));

  const byDay = new Map<string, AttendanceBacklogResponseDto['days'][number]['sections']>();
  for (const { date, section } of owed) {
    if (taken.has(`${date}#${section.sectionId}`)) continue;
    const list = byDay.get(date) ?? [];
    list.push({
      sectionId: section.sectionId,
      ...(section.sectionName && { sectionName: section.sectionName }),
      ...(section.sectionNumber && { sectionNumber: section.sectionNumber }),
      ...((section.courseName || section.courseCode) && { courseName: section.courseName || section.courseCode }),
      ...(section.primaryTeacherId && { primaryTeacherId: section.primaryTeacherId }),
      ...(section.primaryTeacherName && { teacherName: section.primaryTeacherName }),
    });
    byDay.set(date, list);
  }
  const days = schoolDays.filter((d) => byDay.has(d)).reverse().map((date) => ({ date, sections: byDay.get(date)! }));
  return {
    schoolId,
    view: 'backlog',
    windowDays,
    from: schoolDays[0],
    to: schoolDays[schoolDays.length - 1],
    days,
    missingCount: days.reduce((n, d) => n + d.sections.length, 0),
  };
}
