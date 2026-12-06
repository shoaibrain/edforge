/**
 * Bell Schedule Service - BellSchedule CRUD
 *
 * Manages Ed-Fi BellSchedule entities (named schedules defining
 * class period times for specific day types and date ranges).
 * Includes period overlap validation and default schedule management.
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import { claimSingleHolder } from '../common/services/single-holder';
import {
  BellSchedule,
  BellScheduleKeyBuilder,
  createBellScheduleEntity,
  calculateTotalInstructionalTime,
  validatePeriodsNoOverlap,
} from '../common/entities/bell-schedule.entity';
import {
  CalendarDate,
  CalendarDateKeyBuilder,
} from '../common/entities/calendar-date.entity';
import { SchoolConfiguration } from '../common/entities/department.entity';
import { RequestContext, PaginatedResult, EntityKeyBuilder } from '../common/entities/base.entity';
import type {
  CreateBellScheduleDto,
  UpdateBellScheduleDto,
  BellScheduleResponseDto,
  ApplyBellSchedulePresetDto,
  PeriodType,
} from '@aibrains/shared-types';
import {
  validateBellSchedule,
  type SchoolHoursConfig,
  resolveBellSchedulePreset,
  computeInstructionalMinutes,
} from '@aibrains/shared-types';
import { Tenant } from '../common/entities/tenant.entity';

/**
 * Exhaustive classification of every Ed-Fi `PeriodType` for school-hours
 * validation (#461). Only `'instructional'` periods are subject to the
 * configured class-period duration check; every other period type (including
 * `'passing'`, `'study_hall'`, `'extracurricular'`) is a non-class break.
 *
 * Keyed by `Record<PeriodType, 'class' | 'break'>` so adding a new `PeriodType`
 * to `@aibrains/shared-types` fails typecheck until classified here.
 */
export const PERIOD_TYPE_KIND: Record<PeriodType, 'class' | 'break'> = {
  instructional: 'class',
  homeroom: 'break',
  lunch: 'break',
  recess: 'break',
  passing: 'break',
  assembly: 'break',
  advisory: 'break',
  study_hall: 'break',
  extracurricular: 'break',
};

export function toSchoolHoursPeriodKind(
  periodType: PeriodType | undefined,
): 'class' | 'break' {
  if (!periodType) return 'class';
  return PERIOD_TYPE_KIND[periodType] ?? 'break';
}

@Injectable()
export class BellScheduleService {
  private readonly logger = new Logger(BellScheduleService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  /**
   * Create a new bell schedule
   */
  async createBellSchedule(
    schoolId: string,
    createDto: CreateBellScheduleDto,
    context: RequestContext,
  ): Promise<BellScheduleResponseDto> {
    const now = new Date().toISOString();
    const bellScheduleId = uuid();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Validate no overlapping periods within this schedule
    if (!validatePeriodsNoOverlap(createDto.classPeriods as any)) {
      throw new ConflictException('Class periods within this schedule have overlapping times');
    }

    // Validate bell schedule against school hours
    const schoolConfig = await this.dynamoDBClient.getItem<SchoolConfiguration>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolConfig(schoolId),
    );
    if (schoolConfig) {
      const hoursConfig: SchoolHoursConfig = {
        startTime: schoolConfig.startTime || '08:00',
        endTime: schoolConfig.endTime || '15:30',
        schoolDays: schoolConfig.schoolDays || [1, 2, 3, 4, 5],
        periodDuration: schoolConfig.periodDuration || 45,
      };
      const periods = (createDto.classPeriods as any[]).map((p, i) => ({
        number: i + 1,
        startTime: p.startTime,
        endTime: p.endTime,
        type: toSchoolHoursPeriodKind(p.periodType),
        label: p.classPeriodName || `Period ${i + 1}`,
      }));
      // Pass dayType so the validator gates its period-duration uniformity
      // check on regular days only (testing / half-day / etc. legitimately
      // have non-uniform blocks). createBellScheduleSchema defaults dayType
      // to 'regular' if omitted, so this is always populated by the schema.
      const hoursErrors = validateBellSchedule(periods, hoursConfig, createDto.dayType);
      if (hoursErrors.length > 0) {
        throw new BadRequestException(`Bell schedule violates school hours: ${hoursErrors.join('; ')}`);
      }
    }

    // Calculate instructional time from periods
    const totalInstructionalTime =
      createDto.totalInstructionalTime ??
      calculateTotalInstructionalTime(createDto.classPeriods as any);

    const entity = createBellScheduleEntity(
      context.tenantId,
      schoolId,
      bellScheduleId,
      {
        bellScheduleName: createDto.bellScheduleName,
        alternateDayName: createDto.alternateDayName,
        dayType: createDto.dayType ?? 'regular',
        classPeriods: createDto.classPeriods as any,
        totalInstructionalTime,
        startTime: createDto.startTime,
        endTime: createDto.endTime,
        effectiveDate: createDto.effectiveDate,
        endDate: createDto.endDate,
        isDefault: createDto.isDefault ?? false,
        isActive: createDto.isActive ?? true,
        description: createDto.description,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      },
    );

    if (entity.isDefault) {
      await this.claimDefault(client, schoolId, entity.entityKey, context, {
        Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' },
      });
    } else {
      await this.dynamoDBClient.putItem(client, entity);
    }

    this.logger.log(
      `BellSchedule created: ${entity.bellScheduleName} (${bellScheduleId}) for school ${schoolId}`,
    );

    return this.toResponse(entity);
  }

  /**
   * Apply an archetype-supplied bell-schedule preset (C3.4 + C3.5).
   *
   * Resolves the tenant's archetype from the Tenant METADATA row, looks
   * up the matching preset from `ARCHETYPE_BELL_PRESETS`, builds a
   * `CreateBellScheduleDto`, and delegates to `createBellSchedule` so
   * overlap-checks, school-hours-validation, default-promotion, and
   * audit emission all go through the same path as a hand-authored
   * create. Result is operator-editable post-apply — presets are
   * defaults, not contracts.
   *
   * Falls back to GENERIC if the tenant's archetype isn't active in
   * V1, matching `resolveBellSchedulePreset`'s behavior.
   */
  async applyPreset(
    schoolId: string,
    dto: ApplyBellSchedulePresetDto,
    context: RequestContext,
  ): Promise<BellScheduleResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const tenant = await this.dynamoDBClient.getItem<Tenant>(
      client,
      context.tenantId,
      EntityKeyBuilder.tenantMetadata(),
    );
    const archetype = tenant?.archetype ?? null;

    const preset = resolveBellSchedulePreset(archetype, dto.type);
    const totalInstructional = computeInstructionalMinutes(preset);

    const overallStart = preset.classPeriods[0]?.startTime;
    const overallEnd = preset.classPeriods[preset.classPeriods.length - 1]?.endTime;

    const createDto: CreateBellScheduleDto = {
      bellScheduleName: dto.bellScheduleName ?? preset.bellScheduleName,
      dayType: preset.dayType,
      classPeriods: preset.classPeriods.map((p) => ({
        classPeriodName: p.classPeriodName,
        periodNumber: p.periodNumber,
        periodType: p.periodType,
        startTime: p.startTime,
        endTime: p.endTime,
        durationMinutes: p.durationMinutes,
        isAcademic: p.isAcademic,
      })),
      totalInstructionalTime: totalInstructional,
      startTime: overallStart,
      endTime: overallEnd,
      effectiveDate: dto.effectiveDate,
      endDate: dto.endDate,
      isDefault: dto.isDefault ?? false,
      isActive: true,
      description: preset.description,
    };

    this.logger.log(
      `applyPreset: schoolId=${schoolId} archetype=${archetype ?? 'fallback:GENERIC'} ` +
      `type=${dto.type} periods=${createDto.classPeriods.length} ` +
      `instructional=${totalInstructional}min`,
    );

    return this.createBellSchedule(schoolId, createDto, context);
  }

  /**
   * Get bell schedule by ID
   */
  async getBellSchedule(
    schoolId: string,
    bellScheduleId: string,
    context: RequestContext,
  ): Promise<BellScheduleResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.dynamoDBClient.getItem<BellSchedule>(
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
    );

    if (!entity) {
      throw new NotFoundException('Bell schedule not found');
    }

    return this.toResponse(entity);
  }

  /**
   * List bell schedules for a school
   */
  async listBellSchedules(
    schoolId: string,
    context: RequestContext,
  ): Promise<PaginatedResult<BellScheduleResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.query<BellSchedule>(
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType',
      { ':entityType': 'BELLSCHEDULE' },
      undefined,
      50,
    );

    // Sort by name for consistent ordering
    const sorted = result.items.sort((a, b) =>
      a.bellScheduleName.localeCompare(b.bellScheduleName),
    );

    return {
      items: sorted.map((s) => this.toResponse(s)),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Update bell schedule
   */
  async updateBellSchedule(
    schoolId: string,
    bellScheduleId: string,
    updateDto: UpdateBellScheduleDto,
    context: RequestContext,
  ): Promise<BellScheduleResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.dynamoDBClient.getItem<BellSchedule>(
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
    );

    if (!entity) {
      throw new NotFoundException('Bell schedule not found');
    }

    // If classPeriods are being updated, validate and recalculate
    if (updateDto.classPeriods) {
      if (!validatePeriodsNoOverlap(updateDto.classPeriods as any)) {
        throw new ConflictException('Class periods within this schedule have overlapping times');
      }
    }

    if (updateDto.isDefault === true && !entity.isDefault) {
      await this.claimDefault(client, schoolId, entity.entityKey, context, this.setDefaultItem(entity.entityKey, context));
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    if (updateDto.bellScheduleName !== undefined) {
      updates.push('bellScheduleName = :bellScheduleName');
      values[':bellScheduleName'] = updateDto.bellScheduleName;
    }
    if (updateDto.alternateDayName !== undefined) {
      updates.push('alternateDayName = :alternateDayName');
      values[':alternateDayName'] = updateDto.alternateDayName;
    }
    if (updateDto.dayType !== undefined) {
      updates.push('dayType = :dayType');
      values[':dayType'] = updateDto.dayType;
    }
    if (updateDto.classPeriods !== undefined) {
      updates.push('classPeriods = :classPeriods');
      values[':classPeriods'] = updateDto.classPeriods;

      // Recalculate computed fields
      const newTotalInstructionalTime = calculateTotalInstructionalTime(updateDto.classPeriods as any);
      updates.push('totalInstructionalTime = :totalInstructionalTime');
      values[':totalInstructionalTime'] = newTotalInstructionalTime;
      updates.push('periodCount = :periodCount');
      values[':periodCount'] = updateDto.classPeriods.length;
      updates.push('instructionalPeriodCount = :instructionalPeriodCount');
      values[':instructionalPeriodCount'] = (updateDto.classPeriods as any[]).filter(
        (p: any) => p.isAcademic,
      ).length;
    }
    if (updateDto.totalInstructionalTime !== undefined && !updateDto.classPeriods) {
      updates.push('totalInstructionalTime = :totalInstructionalTime');
      values[':totalInstructionalTime'] = updateDto.totalInstructionalTime;
    }
    if (updateDto.startTime !== undefined) {
      updates.push('startTime = :startTime');
      values[':startTime'] = updateDto.startTime;
    }
    if (updateDto.endTime !== undefined) {
      updates.push('endTime = :endTime');
      values[':endTime'] = updateDto.endTime;
    }
    if (updateDto.effectiveDate !== undefined) {
      updates.push('effectiveDate = :effectiveDate');
      values[':effectiveDate'] = updateDto.effectiveDate;
    }
    if (updateDto.endDate !== undefined) {
      updates.push('endDate = :endDate');
      values[':endDate'] = updateDto.endDate;
    }
    if (updateDto.isDefault === false) {
      updates.push('isDefault = :isDefault');
      values[':isDefault'] = false;
    }
    if (updateDto.isActive !== undefined) {
      updates.push('isActive = :isActive');
      values[':isActive'] = updateDto.isActive;
    }
    if (updateDto.description !== undefined) {
      updates.push('#desc = :description');
      values[':description'] = updateDto.description;
      names['#desc'] = 'description';
    }

    if (updates.length === 0) {
      return this.toResponse(updateDto.isDefault === true ? { ...entity, isDefault: true } : entity);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;

    const updated = await this.dynamoDBClient.updateItem<BellSchedule>(
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
      `SET ${updates.join(', ')}`,
      values,
      undefined,
      Object.keys(names).length > 0 ? names : undefined,
    );

    this.logger.log(`BellSchedule updated: ${bellScheduleId}`);

    return this.toResponse(updated);
  }

  /**
   * Delete bell schedule
   */
  async deleteBellSchedule(
    schoolId: string,
    bellScheduleId: string,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.dynamoDBClient.getItem<BellSchedule>(
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
    );

    if (!entity) {
      throw new NotFoundException('Bell schedule not found');
    }

    // Referential integrity: check if any calendar dates reference this schedule
    const inUse = await this.dynamoDBClient.firstMatch<CalendarDate>(
      client,
      context.tenantId,
      CalendarDateKeyBuilder.calendarDatesPrefix(schoolId),
      {
        filterExpression: 'bellScheduleId = :bellScheduleId',
        expressionAttributeValues: { ':bellScheduleId': bellScheduleId },
      },
    );

    if (inUse) {
      throw new ConflictException(
        'Cannot delete bell schedule assigned to calendar dates. Remove calendar assignments first.',
      );
    }

    await this.dynamoDBClient.deleteItem(
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
    );

    this.logger.log(`BellSchedule deleted: ${bellScheduleId} from school ${schoolId}`);
  }

  /**
   * Set a bell schedule as the default for a school
   */
  async setDefaultSchedule(
    schoolId: string,
    bellScheduleId: string,
    context: RequestContext,
  ): Promise<BellScheduleResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.dynamoDBClient.getItem<BellSchedule>(
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
    );

    if (!entity) {
      throw new NotFoundException('Bell schedule not found');
    }

    await this.claimDefault(client, schoolId, entity.entityKey, context, this.setDefaultItem(entity.entityKey, context));
    const updated = { ...entity, isDefault: true, updatedBy: context.userId };

    this.logger.log(`BellSchedule set as default: ${bellScheduleId} for school ${schoolId}`);

    return this.toResponse(updated);
  }

  // ============================================
  // Private Helpers
  // ============================================

  /**
   * ACAD-7.B09 (#1292) — the school's single default schedule: every page of
   * its schedules is checked and the previous default is cleared in the same
   * transaction that sets the new one (see claimSingleHolder).
   */
  private async claimDefault(
    client: DynamoDBDocumentClient,
    schoolId: string,
    targetKey: string,
    context: RequestContext,
    setTarget: NonNullable<TransactWriteCommandInput['TransactItems']>[number],
  ): Promise<void> {
    await claimSingleHolder(this.dynamoDBClient, client, context.tenantId, {
      lockKey: `SCHOOL#${schoolId}#HOLDER#BELL_DEFAULT`,
      targetKey,
      setTarget,
      flagged: () => queryEveryPage<BellSchedule>(
        this.dynamoDBClient, client, context.tenantId, BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
        'entityType = :entityType AND isDefault = :true', { ':entityType': 'BELLSCHEDULE', ':true': true }, 500, true,
      ),
      holds: (row) => row.entityType === 'BELLSCHEDULE' && row.isDefault === true,
      clear: {
        UpdateExpression: 'SET isDefault = :false, updatedAt = :now',
        ExpressionAttributeValues: { ':false': false, ':now': new Date().toISOString() },
      },
    });
  }

  private setDefaultItem(entityKey: string, context: RequestContext): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: 'SET isDefault = :true, updatedAt = :now, updatedBy = :by',
        ExpressionAttributeValues: { ':true': true, ':now': new Date().toISOString(), ':by': context.userId },
        ConditionExpression: 'attribute_exists(entityKey)',
      },
    };
  }

  // ============================================
  // Response Mapper
  // ============================================

  private toResponse(entity: BellSchedule): BellScheduleResponseDto {
    return {
      bellScheduleId: entity.bellScheduleId,
      schoolId: entity.schoolId,
      tenantId: entity.tenantId,
      bellScheduleName: entity.bellScheduleName,
      alternateDayName: entity.alternateDayName,
      totalInstructionalTime: entity.totalInstructionalTime,
      dayType: entity.dayType as BellScheduleResponseDto['dayType'],
      classPeriods: entity.classPeriods as any,
      startTime: entity.startTime,
      endTime: entity.endTime,
      effectiveDate: entity.effectiveDate,
      endDate: entity.endDate,
      isDefault: entity.isDefault,
      isActive: entity.isActive,
      periodCount: entity.periodCount,
      instructionalPeriodCount: entity.instructionalPeriodCount,
      description: entity.description,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }
}
