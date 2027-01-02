import { Injectable, Logger } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import type { SchoolCalendarStudentDay } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { SchoolAttendance } from '../common/entities/school-attendance.entity';
import { ATTENDING_STATUSES } from '../attendance-day/day-state';
import { AbsenceRegister } from '../messaging/absence-register';
import { busDay } from '../transport/bus-day';
import { AttendancePolicyResolverService } from './attendance-policy-resolver.service';

type Mark = { studentId: string; status: string; checkInTime?: string };

/**
 * A present or late child shows as soon as anyone marks them; an absence only
 * once the day's attendance is final, so a late arrival is never shown absent.
 */
export function dayAttendance(
  marks: readonly Mark[], schoolDay: (Mark & { excused?: boolean }) | undefined, final: boolean,
): SchoolCalendarStudentDay['attendance'] {
  const all = schoolDay ? [...marks, schoolDay] : [...marks];
  const attending = all.filter((m) => ATTENDING_STATUSES.has(m.status));
  if (attending.length) {
    const checkInTime = attending.map((m) => m.checkInTime).filter((t): t is string => !!t).sort()[0];
    return {
      status: attending.some((m) => m.status === 'late' || m.status === 'tardy') ? 'late' : 'present',
      ...(checkInTime && { checkInTime }),
    };
  }
  if (!final || !all.length) return null;
  const status = schoolDay?.status ?? (all.some((m) => m.status === 'excused') ? 'excused' : all[0].status);
  return status === 'absent' || status === 'excused' ? { status } : null;
}

/** The school calendar's `studentDay` layer: each of the caller's own children on one day. */
@Injectable()
export class StudentDayService {
  private readonly logger = new Logger(StudentDayService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly schoolCalendar: SchoolCalendarService,
    private readonly policyResolver: AttendancePolicyResolverService,
  ) {}

  /** Undefined for staff and for a caller without attendance:view; null when the day could not be read. */
  async read(schoolId: string, requested: string | undefined, context: RequestContext): Promise<{ date: string; items: SchoolCalendarStudentDay[] | null } | undefined> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'student') return undefined;
    const studentIds = scope.studentIds ?? [];
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    const date = requested ?? localIsoDate(timeZone);
    if (!timeZone) return { date, items: null };
    try {
      const permission = await this.identityClient.checkPermission(context.userId, 'attendance', 'view', schoolId, {
        tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role,
      } as unknown as RequestContext);
      if (!permission?.allowed) return undefined;
      const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
      const register = new AbsenceRegister(this.dynamoDb, {
        schoolWeek: (id, ctx) => this.schoolCalendar.schoolWeek(id, ctx.tenantId, ctx),
        mode: (id, ctx) => this.policyResolver.resolveEffectivePolicy(id, ctx).then((p) => p.effectiveMode),
      });
      const [{ final, marks }, schoolDays] = await Promise.all([
        register.dayFor(client, schoolId, date, studentIds, context, true),
        Promise.all(studentIds.map((id) => this.dynamoDb.getItem<SchoolAttendance>(client, context.tenantId, EntityKeyBuilder.schoolAttendance(date, id)))),
      ]);
      const items = await Promise.all(studentIds.map(async (studentId, i): Promise<SchoolCalendarStudentDay> => {
        const row = schoolDays[i];
        const schoolDay = row && row.schoolId === schoolId && (row as { isActive?: boolean }).isActive !== false ? row : undefined;
        return {
          studentId,
          attendance: dayAttendance(marks.filter((m) => m.studentId === studentId && (m as { isActive?: boolean }).isActive !== false), schoolDay, final.has(studentId)),
          bus: await busDay(this.dynamoDb, client, context, { schoolId, studentId, date, timeZone }).catch((err) => {
            this.logger.warn(`student day bus unavailable for ${schoolId} ${date}: ${(err as Error).message}`);
            return null;
          }),
        };
      }));
      return { date, items };
    } catch (err) {
      this.logger.warn(`student day unavailable for ${schoolId} ${date}: ${(err as Error).message}`);
      return { date, items: null };
    }
  }
}
