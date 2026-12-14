import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  MarkStaffAttendanceDto,
  StaffAttendanceDayDto,
  StaffAttendanceEntryDto,
  StaffAttendanceRangeResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { StaffService } from '../staff/staff.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { SchoolConfiguration } from '../common/entities/department.entity';
import type { Tenant } from '../common/entities/tenant.entity';
import {
  ARCHETYPE_DEFAULTS,
  COUNTRY_DEFAULTS,
  type RegionalSettings,
  type WorkspaceSettings,
} from '../common/entities/workspace-settings.entity';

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
const DAY_MS = 86_400_000;

@Injectable()
export class StaffAttendanceService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly scope: StaffReadScopeService,
    private readonly staff: StaffService,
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
   * marked the day since the client read it.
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

  private timeZone(context: RequestContext): Promise<string> {
    return tenantTimeZone(this.dynamoDBClient, context);
  }
}

/**
 * The tenant's time zone from WorkspaceSettings; when the setting is unset,
 * the archetype's default, then the country's (archetype wins, as when the
 * workspace defaults are created), else UTC.
 */
export async function tenantTimeZone(dynamoDBClient: DynamoDBClientService, context: RequestContext): Promise<string> {
  const client = await dynamoDBClient.getClient(context.tenantId, context.jwtToken);
  const settings = await dynamoDBClient.getItem<WorkspaceSettings>(client, context.tenantId, EntityKeyBuilder.workspaceSettings());
  const regional: Partial<RegionalSettings> | undefined =
    typeof settings?.regional === 'string' ? JSON.parse(settings.regional) : settings?.regional;
  if (regional?.defaultTimezone) return regional.defaultTimezone;
  const tenant = await dynamoDBClient.getItem<Tenant>(client, context.tenantId, EntityKeyBuilder.tenantMetadata());
  const country = (tenant?.country || tenant?.address?.country)?.toUpperCase();
  return (tenant?.archetype && ARCHETYPE_DEFAULTS[tenant.archetype]?.defaultTimezone)
    || (country && COUNTRY_DEFAULTS[country]?.defaultTimezone)
    || 'UTC';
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
