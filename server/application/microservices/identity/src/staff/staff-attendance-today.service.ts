import { Injectable } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { SchoolConfiguration } from '../common/entities/department.entity';
import { StaffAttendanceKeys, type StaffAttendanceDay } from '../staff-attendance/staff-attendance.service';
import { tenantTimeZone } from '../common/services/tenant-time-zone';

export interface StaffToday {
  awayToday: number;
  /** Staff on the roster with no present, late or half-day mark today. */
  notSignedInToday: number;
}

/**
 * Today's staff attendance counts for the directory summary (#1611). Left out
 * (undefined) when the school has staff attendance off or has not marked today.
 */
@Injectable()
export class StaffAttendanceTodayService {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async forSchool(schoolId: string, onStaff: number, context: RequestContext, now: Date = new Date()): Promise<StaffToday | undefined> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const config = await this.dynamoDBClient.getItem<SchoolConfiguration>(client, context.tenantId, EntityKeyBuilder.schoolConfig(schoolId));
    if (config?.features?.staffAttendance !== true) return undefined;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: await tenantTimeZone(this.dynamoDBClient, context) }).format(now);
    const day = await this.dynamoDBClient.getItem<StaffAttendanceDay>(client, context.tenantId, StaffAttendanceKeys.day(schoolId, today));
    if (!day) return undefined;
    const away = day.entries.filter((e) => e.status === 'absent' || e.status === 'on_leave').length;
    const in_ = day.entries.filter((e) => e.status === 'present' || e.status === 'late' || e.status === 'half_day').length;
    return { awayToday: away, notSignedInToday: Math.max(0, onStaff - in_) };
  }
}
