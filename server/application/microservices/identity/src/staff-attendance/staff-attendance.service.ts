import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  MarkStaffAttendanceDto,
  StaffAttendanceDayDto,
  StaffAttendanceEntryDto,
  StaffAttendanceRangeResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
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
const DAY_MS = 86_400_000;

@Injectable()
export class StaffAttendanceService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly scope: StaffReadScopeService,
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

  /** Replaces the day's entries. Refused while the school has staff attendance turned off. */
  async markDay(
    schoolId: string,
    date: string,
    dto: MarkStaffAttendanceDto,
    context: RequestContext,
    today: string = new Date().toISOString().slice(0, 10),
  ): Promise<StaffAttendanceDayDto> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new BadRequestException('date must be YYYY-MM-DD');
    // A day ahead of UTC is still "today" in Asia/Kathmandu; nothing later can be marked.
    const latest = new Date(Date.parse(today) + DAY_MS).toISOString().slice(0, 10);
    if (date > latest) throw new BadRequestException('Attendance cannot be marked for a future day');
    const seen = new Set<string>();
    for (const e of dto.entries) {
      if (seen.has(e.staffId)) throw new BadRequestException(`Staff ${e.staffId} appears twice`);
      seen.add(e.staffId);
    }
    if (!(await this.enabled(schoolId, context))) {
      throw new ConflictException({ errorCode: 'STAFF_ATTENDANCE_OFF', message: 'Staff attendance is turned off for this school. A school admin can turn it on in the school settings.' });
    }

    const now = new Date().toISOString();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.updateItem<StaffAttendanceDay>(
      client,
      context.tenantId,
      StaffAttendanceKeys.day(schoolId, date),
      'SET entityType = :type, schoolId = :school, #date = :date, entries = :entries, markedBy = :by, markedByName = :byName, markedAt = :now, ' +
        'updatedAt = :now, updatedBy = :by, createdAt = if_not_exists(createdAt, :now), createdBy = if_not_exists(createdBy, :by), ' +
        'version = if_not_exists(version, :zero) + :one',
      {
        ':type': 'STAFF_ATTENDANCE',
        ':school': schoolId,
        ':date': date,
        ':entries': dto.entries.map((e) => ({ ...e })),
        ':by': context.userId,
        ':byName': context.username ?? context.email,
        ':now': now,
        ':zero': 0,
        ':one': 1,
      },
      undefined,
      { '#date': 'date' },
    );
    return toDayDto(row);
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
