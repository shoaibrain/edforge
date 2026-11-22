/**
 * Calendar Service - Calendar entity CRUD
 *
 * Manages Ed-Fi Calendar entities (the intermediary between School and CalendarDate).
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import { claimSingleHolder } from '../common/services/single-holder';
import {
  Calendar,
  CalendarKeyBuilder,
  createCalendarEntity,
} from '../common/entities/calendar.entity';
import { RequestContext, PaginatedResult } from '../common/entities/base.entity';
import type { CreateCalendarDto, UpdateCalendarDto, CalendarResponseDto } from '@aibrains/shared-types';

@Injectable()
export class CalendarService {
  private readonly logger = new Logger(CalendarService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  /**
   * Create a new calendar
   */
  async createCalendar(
    schoolId: string,
    createDto: CreateCalendarDto,
    context: RequestContext
  ): Promise<CalendarResponseDto> {
    const now = new Date().toISOString();
    const calendarId = uuid();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const calendar = createCalendarEntity(
      context.tenantId,
      schoolId,
      calendarId,
      {
        academicYearId: createDto.academicYearId,
        calendarCode: createDto.calendarCode,
        calendarTypeDescriptor: createDto.calendarTypeDescriptor,
        gradeLevels: createDto.gradeLevels,
        isDefault: createDto.isDefault ?? false,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    if (calendar.isDefault) {
      await this.claimDefault(client, schoolId, calendar.academicYearId, calendar.entityKey, context, this.putItem(calendar), false);
    } else {
      await this.dynamoDBClient.putItem(client, calendar);
    }

    this.logger.log(`Calendar created: ${calendar.calendarCode} (${calendarId}) for school ${schoolId}`);

    return this.toCalendarResponse(calendar);
  }

  /**
   * Get calendar by ID
   */
  async getCalendar(
    schoolId: string,
    calendarId: string,
    context: RequestContext
  ): Promise<CalendarResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const calendar = await this.dynamoDBClient.getItem<Calendar>(
      client,
      context.tenantId,
      CalendarKeyBuilder.calendar(schoolId, calendarId)
    );

    if (!calendar) {
      throw new NotFoundException('Calendar not found');
    }

    return this.toCalendarResponse(calendar);
  }

  /**
   * List calendars for a school
   */
  async listCalendars(
    schoolId: string,
    context: RequestContext
  ): Promise<PaginatedResult<CalendarResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.query<Calendar>(
      client,
      context.tenantId,
      CalendarKeyBuilder.calendarsPrefix(schoolId),
      'entityType = :entityType',
      { ':entityType': 'CALENDAR' },
      undefined,
      50
    );

    return {
      items: result.items.map(c => this.toCalendarResponse(c)),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Get or create default calendar for school+year
   */
  async getOrCreateDefaultCalendar(
    schoolId: string,
    academicYearId: string,
    context: RequestContext
  ): Promise<CalendarResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.yearDefaults(client, schoolId, academicYearId, context);
    if (existing.length > 0) return this.toCalendarResponse(existing[0]);

    // Auto-create the default "Student" calendar. A concurrent get-or-create
    // that lands first makes this one 'held'; it then returns the winner's.
    const now = new Date().toISOString();
    const calendar = createCalendarEntity(context.tenantId, schoolId, uuid(), {
      academicYearId,
      calendarCode: `STUDENT-${new Date().getFullYear()}`,
      calendarTypeDescriptor: 'student',
      isDefault: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });
    const claim = await this.claimDefault(client, schoolId, academicYearId, calendar.entityKey, context, this.putItem(calendar), true);
    if (claim === 'claimed') return this.toCalendarResponse(calendar);
    const winner = (await this.yearDefaults(client, schoolId, academicYearId, context, true))[0];
    if (!winner) throw new ConflictException('The default calendar changed while it was being created; retry.');
    return this.toCalendarResponse(winner);
  }

  /**
   * Update calendar
   */
  async updateCalendar(
    schoolId: string,
    calendarId: string,
    updateDto: UpdateCalendarDto,
    context: RequestContext
  ): Promise<CalendarResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const calendar = await this.dynamoDBClient.getItem<Calendar>(
      client,
      context.tenantId,
      CalendarKeyBuilder.calendar(schoolId, calendarId)
    );

    if (!calendar) {
      throw new NotFoundException('Calendar not found');
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};

    if (updateDto.calendarCode) {
      updates.push('calendarCode = :calendarCode');
      values[':calendarCode'] = updateDto.calendarCode;
    }
    if (updateDto.calendarTypeDescriptor) {
      updates.push('calendarTypeDescriptor = :calendarTypeDescriptor');
      values[':calendarTypeDescriptor'] = updateDto.calendarTypeDescriptor;
    }
    if (updateDto.gradeLevels !== undefined) {
      updates.push('gradeLevels = :gradeLevels');
      values[':gradeLevels'] = updateDto.gradeLevels;
    }
    if (updateDto.isDefault === true && !calendar.isDefault) {
      await this.claimDefault(client, schoolId, calendar.academicYearId, calendar.entityKey, context, {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: calendar.entityKey },
          UpdateExpression: 'SET isDefault = :true',
          ExpressionAttributeValues: { ':true': true },
          ConditionExpression: 'attribute_exists(entityKey)',
        },
      }, false);
    } else if (updateDto.isDefault === false) {
      updates.push('isDefault = :isDefault');
      values[':isDefault'] = false;
    }

    if (updates.length === 0) {
      return this.toCalendarResponse(updateDto.isDefault === true ? { ...calendar, isDefault: true } : calendar);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;

    const updatedCalendar = await this.dynamoDBClient.updateItem<Calendar>(
      client,
      context.tenantId,
      CalendarKeyBuilder.calendar(schoolId, calendarId),
      `SET ${updates.join(', ')}`,
      values
    );

    this.logger.log(`Calendar updated: ${calendarId}`);

    return this.toCalendarResponse(updatedCalendar);
  }

  /** The school+year's default calendars, every page of the school's calendars. */
  private async yearDefaults(
    client: DynamoDBDocumentClient, schoolId: string, academicYearId: string, context: RequestContext, consistentRead = false,
  ): Promise<Calendar[]> {
    const rows = await queryEveryPage<Calendar>(
      this.dynamoDBClient, client, context.tenantId, CalendarKeyBuilder.calendarsPrefix(schoolId),
      'entityType = :entityType AND isDefault = :true', { ':entityType': 'CALENDAR', ':true': true }, 500, consistentRead,
    );
    return rows.filter((c) => c.academicYearId === academicYearId);
  }

  /** ACAD-7.B09 (#1295) — one default calendar per school and year (see claimSingleHolder). */
  private claimDefault(
    client: DynamoDBDocumentClient,
    schoolId: string,
    academicYearId: string,
    targetKey: string,
    context: RequestContext,
    setTarget: NonNullable<TransactWriteCommandInput['TransactItems']>[number],
    onlyIfNone: boolean,
  ): Promise<'claimed' | 'held'> {
    return claimSingleHolder(this.dynamoDBClient, client, context.tenantId, {
      lockKey: `SCHOOL#${schoolId}#HOLDER#CALENDAR_DEFAULT#${academicYearId}`,
      targetKey,
      setTarget,
      onlyIfNone,
      flagged: () => this.yearDefaults(client, schoolId, academicYearId, context, true),
      holds: (row) => row.entityType === 'CALENDAR' && row.isDefault === true && row.academicYearId === academicYearId,
      clear: { UpdateExpression: 'SET isDefault = :false', ExpressionAttributeValues: { ':false': false } },
    });
  }

  private putItem(calendar: Calendar): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return { Put: { TableName: this.dynamoDBClient.getTableName(), Item: calendar, ConditionExpression: 'attribute_not_exists(entityKey)' } };
  }

  // ============================================
  // Response Mapper
  // ============================================

  private toCalendarResponse(calendar: Calendar): CalendarResponseDto {
    return {
      calendarId: calendar.calendarId,
      schoolId: calendar.schoolId,
      academicYearId: calendar.academicYearId,
      calendarCode: calendar.calendarCode,
      calendarTypeDescriptor: calendar.calendarTypeDescriptor,
      gradeLevels: calendar.gradeLevels as CalendarResponseDto['gradeLevels'],
      isDefault: calendar.isDefault,
      createdAt: calendar.createdAt,
      updatedAt: calendar.updatedAt,
    };
  }
}
