/**
 * #2420 — which of a leader's chosen classrooms still owe their attendance
 * register on a day, and the teacher a reminder goes to.
 *
 * A classroom owes the register when it is due that day (the same
 * `sectionsDueOn` rule the overview and the backlog use) and has no
 * "attendance taken" marker with a student recorded. Read-only: nothing in
 * attendance changes.
 */
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import type { AttendancePolicy } from '@aibrains/shared-types';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionAttendanceTaken } from '../common/entities/section-attendance-taken.entity';
import { sectionsDueOn } from '../common/section-operational';
import type { DataScope, DataScopeService } from '../common/services/data-scope.service';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { IdentityClientService } from '../common/services/identity-client.service';
import type { SchoolCalendarService } from '../common/services/school-calendar.service';
import { staffOnDate } from '../sections/section-staff';

/** How far back a register can still be chased: the longest backlog window a school can set. */
export const REGISTER_REMINDER_MAX_DAYS_BACK = 30;

export interface RegisterRemindersDeps {
  dynamoDBClient: DynamoDBClientService;
  dataScope: Pick<DataScopeService, 'isSectionInScope'>;
  identityClient: Pick<IdentityClientService, 'getTenantTimezone'>;
  schoolCalendar: Pick<SchoolCalendarService, 'range'>;
  attendanceMode: (schoolId: string, context: RequestContext) => Promise<AttendancePolicy | undefined>;
}

export type RegisterReminderTarget =
  | { sectionId: string; status: 'owed'; classroom: string; teacherId: string; isToday: boolean }
  | { sectionId: string; status: 'skipped'; why: 'not_found' | 'not_due' | 'already_taken' | 'no_teacher' };

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const unavailable = () => new ServiceUnavailableException({
  code: 'NUDGE_ATTENDANCE_UNAVAILABLE',
  message: 'Whether these registers were taken could not be read. Nothing was sent. Retry.',
  meta: {},
});

/** The teacher of record on the day, else the classroom's current primary teacher. */
export function registerTeacher(section: CourseSection, date: string): string | undefined {
  return staffOnDate(section, date).find((s) => s.classroomPosition === 'TeacherOfRecord')?.staffId ?? section.primaryTeacherId;
}

export async function registersToRemind(
  deps: RegisterRemindersDeps,
  schoolId: string,
  date: string,
  sectionIds: readonly string[],
  scope: DataScope,
  context: RequestContext,
): Promise<RegisterReminderTarget[]> {
  const today = localIsoDate(await Promise.resolve(deps.identityClient.getTenantTimezone(context)).catch(() => null) ?? null);
  if (Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || date > today || date < addDays(today, -REGISTER_REMINDER_MAX_DAYS_BACK)) {
    throw new BadRequestException({
      code: 'NUDGE_INVALID',
      message: `date must be the school's today or one of the ${REGISTER_REMINDER_MAX_DAYS_BACK} days before it`,
      meta: { fields: ['date'], today },
    });
  }

  let calendar: Awaited<ReturnType<SchoolCalendarService['range']>>;
  try {
    calendar = await deps.schoolCalendar.range(schoolId, { from: date, to: date }, context);
  } catch {
    throw unavailable();
  }
  const day = calendar.days.find((d) => d.date === date);
  if (!day?.isInstructionalDay) return sectionIds.map((sectionId) => ({ sectionId, status: 'skipped', why: 'not_due' }));

  const client = await deps.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
  let sections: CourseSection[];
  try {
    sections = await deps.dynamoDBClient.batchGetItems<CourseSection>(
      client,
      sectionIds.map((sectionId) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId) })),
    );
  } catch {
    throw unavailable();
  }
  const found = new Map(
    sections
      .filter((s) => s.entityType === 'SECTION' && s.schoolId === schoolId && deps.dataScope.isSectionInScope(scope, s.sectionId))
      .map((s) => [s.sectionId, s]),
  );

  const [mode, registerFlagOn] = await Promise.all([
    deps.attendanceMode(schoolId, context),
    academicFlagOn('acadRegisterSections', context.tenantId),
  ]);
  const due = new Set(sectionsDueOn([...found.values()], date, { schoolWeek: calendar.schoolWeek, registerFlagOn, mode }).map((s) => s.sectionId));

  let markers: SectionAttendanceTaken[] = [];
  if (due.size > 0) {
    try {
      markers = await deps.dynamoDBClient.batchGetItems<SectionAttendanceTaken>(
        client,
        [...due].map((sectionId) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.sectionAttendanceTaken(date, sectionId) })),
      );
    } catch {
      throw unavailable();
    }
  }
  const taken = new Set(markers.filter((m) => m.date === date && (m.studentsRecorded ?? 1) > 0).map((m) => m.sectionId));

  return sectionIds.map((sectionId): RegisterReminderTarget => {
    const section = found.get(sectionId);
    if (!section) return { sectionId, status: 'skipped', why: 'not_found' };
    if (!due.has(sectionId)) return { sectionId, status: 'skipped', why: 'not_due' };
    if (taken.has(sectionId)) return { sectionId, status: 'skipped', why: 'already_taken' };
    const teacherId = registerTeacher(section, date);
    if (!teacherId) return { sectionId, status: 'skipped', why: 'no_teacher' };
    const classroom = [section.sectionName, section.courseName || section.courseCode].filter(Boolean).join(' · ') || 'your classroom';
    return { sectionId, status: 'owed', classroom, teacherId, isToday: date === today };
  });
}
