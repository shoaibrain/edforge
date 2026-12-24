import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  MarkStaffAttendanceDto,
  StaffAttendanceDayDto,
  StaffAttendanceEntryDto,
  StaffAttendanceRangeResponseDto,
} from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { StaffService } from '../staff/staff.service';
import { LeaveService } from '../leave/leave.service';
import { tenantTimeZone } from '../common/services/tenant-time-zone';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { SchoolConfiguration } from '../common/entities/department.entity';

/** One school's staff attendance for one day: SCHOOL#{schoolId}#STAFF_ATTENDANCE#{date}. */
export interface StaffAttendanceDay extends BaseEntity {
  entityType: 'STAFF_ATTENDANCE';
  schoolId: string;
  date: string;
  entries: StaffAttendanceEntryDto[];
  markedBy: string;
  markedByName?: string;
  markedAt: string;
}

export const StaffAttendanceKeys = {
  day: (schoolId: string, date: string): string => `SCHOOL#${schoolId}#STAFF_ATTENDANCE#${date}`,
};

const MAX_RANGE_DAYS = 62;
/** Statuses that say the person worked that day, which approved full-day leave contradicts. */
const AT_WORK = new Set<StaffAttendanceEntryDto['status']>(['present', 'late', 'half_day']);
const DAY_MS = 86_400_000;

@Injectable()
export class StaffAttendanceService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly scope: StaffReadScopeService,
    private readonly staff: StaffService,
    private readonly leave: LeaveService,
  ) {}

  /** TenantAdmin, or a Principal / VicePrincipal of the school. */
  async assertCanManage(schoolId: string, context: RequestContext): Promise<void> {
    if (context.globalRole === 'TenantAdmin') return;
    if ((await this.scope.leadSchools(context)).has(schoolId)) return;
    throw new ForbiddenException("Only an admin or the school's principal or vice principal can see or mark staff attendance");
  }

  async enabled(schoolId: string, context: RequestContext): Promise<boolean> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const config = await this.dynamoDBClient.getItem<SchoolConfiguration>(client, context.tenantId, EntityKeyBuilder.schoolConfig(schoolId));
    if (!config) throw new NotFoundException(`School ${schoolId} not found`);
    return config.features?.staffAttendance === true;
  }

  async listRange(schoolId: string, from: string, to: string, context: RequestContext): Promise<StaffAttendanceRangeResponseDto> {
    if (from > to) throw new BadRequestException('from must be on or before to');
    if ((Date.parse(to) - Date.parse(from)) / DAY_MS > MAX_RANGE_DAYS) throw new BadRequestException(`the range can span at most ${MAX_RANGE_DAYS} days`);
    const enabled = await this.enabled(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const days: StaffAttendanceDay[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.queryKeyRange<StaffAttendanceDay>(
        client,
        context.tenantId,
        StaffAttendanceKeys.day(schoolId, from),
        StaffAttendanceKeys.day(schoolId, to),
        { startKey },
      );
      days.push(...page.items);
      startKey = page.lastEvaluatedKey;
    } while (startKey);
    return { enabled, days: days.map(toDayDto) };
  }

  /**
   * Replaces the day's entries. Refused while the school has staff attendance
   * turned off, for a day after today in the tenant's time zone, for anyone
   * not on the school's staff, and (with `expectedVersion`) when someone else
   * marked the day since the client read it. While `acadStaffAttendanceLeaveCheck`
   * is on, also refused when it marks someone on approved full-day leave that
   * day as at work (#2429).
   */
  async markDay(
    schoolId: string,
    date: string,
    dto: MarkStaffAttendanceDto,
    context: RequestContext,
    now: Date = new Date(),
  ): Promise<StaffAttendanceDayDto> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new BadRequestException('date must be YYYY-MM-DD');
    const tenantToday = new Intl.DateTimeFormat('en-CA', { timeZone: await this.timeZone(context) }).format(now);
    if (date > tenantToday) throw new BadRequestException('Attendance cannot be marked for a future day');
    const seen = new Set<string>();
    for (const e of dto.entries) {
      if (seen.has(e.staffId)) throw new BadRequestException(`Staff ${e.staffId} appears twice`);
      seen.add(e.staffId);
    }
    if (!(await this.enabled(schoolId, context))) {
      throw new ConflictException({ code: 'STAFF_ATTENDANCE_OFF', message: 'Staff attendance is turned off for this school. A school admin can turn it on in the school settings.' });
    }
    const onStaff = new Set((await this.staff.schoolStaff(schoolId, context)).map(({ staff }) => staff.staffId));
    const strangers = [...seen].filter((id) => !onStaff.has(id));
    if (strangers.length) {
      throw new BadRequestException({ code: 'STAFF_NOT_AT_SCHOOL', message: 'Some entries are not on this school\'s staff', staffIds: strangers });
    }
    if (await academicFlagOn('acadStaffAttendanceLeaveCheck', context.tenantId)) {
      await this.assertNotOnApprovedLeave(schoolId, date, dto.entries, context);
    }

    const at = now.toISOString();
    const values: Record<string, unknown> = {
      ':type': 'STAFF_ATTENDANCE',
      ':school': schoolId,
      ':date': date,
      ':entries': dto.entries.map((e) => ({ ...e })),
      ':by': context.userId,
      ':byName': context.username ?? context.email,
      ':now': at,
      ':zero': 0,
      ':one': 1,
    };
    let condition: string | undefined;
    if (dto.expectedVersion !== undefined) {
      condition = 'attribute_not_exists(version) OR version = :expected';
      values[':expected'] = dto.expectedVersion;
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    try {
      const row = await this.dynamoDBClient.updateItem<StaffAttendanceDay>(
        client,
        context.tenantId,
        StaffAttendanceKeys.day(schoolId, date),
        'SET entityType = :type, schoolId = :school, #date = :date, entries = :entries, markedBy = :by, markedByName = :byName, markedAt = :now, ' +
          'updatedAt = :now, updatedBy = :by, createdAt = if_not_exists(createdAt, :now), createdBy = if_not_exists(createdBy, :by), ' +
          'version = if_not_exists(version, :zero) + :one',
        values,
        condition,
        { '#date': 'date' },
      );
      return toDayDto(row);
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException({
          code: 'STAFF_ATTENDANCE_VERSION_CONFLICT',
          message: 'Someone else marked this day after you opened it. Reload it and mark again.',
        });
      }
      throw err;
    }
  }

  /**
   * Only entries that are new, or whose status differs from the stored day,
   * are checked: a day saved before the leave was approved (or before the
   * switch was on) can still be re-saved for everyone else without first
   * correcting that person. Half-day and hours leave are not refused, since
   * the person may well have worked the rest of the day.
   */
  private async assertNotOnApprovedLeave(
    schoolId: string,
    date: string,
    entries: StaffAttendanceEntryDto[],
    context: RequestContext,
  ): Promise<void> {
    const atWork = entries.filter((e) => AT_WORK.has(e.status));
    if (!atWork.length) return;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const stored = await this.dynamoDBClient.getItem<StaffAttendanceDay>(client, context.tenantId, StaffAttendanceKeys.day(schoolId, date));
    const before = new Map((stored?.entries ?? []).map((e) => [e.staffId, e.status]));
    const changed = atWork.filter((e) => before.get(e.staffId) !== e.status);
    if (!changed.length) return;
    const { items } = await this.leave.listSchoolLeave(schoolId, { from: date, to: date, status: 'approved' }, context);
    // A leave row without durationType predates the field and counts whole days (calculateLeaveDays).
    const away = new Set(items.filter((l) => (l.durationType ?? 'full_day') === 'full_day').map((l) => l.staffId));
    const staffIds = changed.map((e) => e.staffId).filter((id) => away.has(id));
    if (staffIds.length) {
      throw new ConflictException({
        code: 'STAFF_ON_APPROVED_LEAVE',
        message: 'Some staff are on approved leave that day. Mark them on leave, or cancel the leave first.',
        staffIds,
      });
    }
  }

  private timeZone(context: RequestContext): Promise<string> {
    return tenantTimeZone(this.dynamoDBClient, context);
  }
}

function toDayDto(d: StaffAttendanceDay): StaffAttendanceDayDto {
  return {
    schoolId: d.schoolId,
    date: d.date,
    entries: d.entries ?? [],
    markedBy: d.markedBy,
    markedByName: d.markedByName,
    markedAt: d.markedAt,
    version: d.version,
  };
}
