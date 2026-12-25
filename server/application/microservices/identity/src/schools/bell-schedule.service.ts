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
  findOverlappingPeriods,
} from '../common/entities/bell-schedule.entity';
import {
  CalendarDate,
  CalendarDateKeyBuilder,
} from '../common/entities/calendar-date.entity';
import { SchoolConfiguration } from '../common/entities/department.entity';
import { RequestContext, PaginatedResult, EntityKeyBuilder } from '../common/entities/base.entity';
import type { School } from '../common/entities/school.entity';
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
  gradesNotIn,
  isSameGrade,
} from '@aibrains/shared-types';
import { Tenant } from '../common/entities/tenant.entity';
import { ClassPeriodEntity, ClassPeriodKeyBuilder } from '../common/entities/class-period.entity';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { tenantTimeZone } from '../common/services/tenant-time-zone';
import { localIsoDate, VERSION_CONFLICT, versionConflictOr, versionGuard, withGuard } from '@app/common-utils';
import { bellScheduleInEffect, uncoveredGrades, withResolvedClassPeriods, type CoverageBell } from './bell-resolution';

const shiftDay = (iso: string, by: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
};
const dayAfter = (iso: string) => shiftDay(iso, 1);
const dayBefore = (iso: string) => shiftDay(iso, -1);

const supersededEndsOf = (superseded: BellSchedule[]) =>
  superseded.map((o) => ({ bellScheduleId: o.bellScheduleId, previousEndDate: o.endDate ?? null, ...(o.isDefault && { wasDefault: true }) }));

function assertPeriodsUsable(classPeriods: Array<{ startTime: string; endTime: string; classPeriodName?: string }>): void {
  if (classPeriods.length === 0) {
    throw new BadRequestException({ code: 'BELL_NO_CLASS_PERIOD', message: 'A bell needs at least one class period' });
  }
  const clash = findOverlappingPeriods(classPeriods as any);
  if (clash) {
    const [a, b] = clash;
    throw new ConflictException({
      code: 'BELL_PERIODS_OVERLAP',
      message: `${a.classPeriodName ?? 'A period'} (${a.startTime}-${a.endTime}) overlaps ${b.classPeriodName ?? 'the next period'} (${b.startTime}-${b.endTime})`,
      meta: { periods: [a, b].map((p) => ({ classPeriodName: p.classPeriodName, startTime: p.startTime, endTime: p.endTime })) },
    });
  }
}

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

/** Instructional periods are counted by `periodType`, on create (entity factory) and update alike. */
export function instructionalCount(periods: Array<{ periodType?: PeriodType }>): number {
  return periods.filter((p) => (p.periodType ?? 'instructional') === 'instructional').length;
}

/** Audit rows for schedule writes name the fields touched, never their values. */
function fieldsOnly(fields: string[]): Array<{ field: string; oldValue: null; newValue: null }> {
  return fields.map((field) => ({ field, oldValue: null, newValue: null }));
}

@Injectable()
export class BellScheduleService {
  private readonly logger = new Logger(BellScheduleService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
  ) {}

  /** #1967 — the school's today in the tenant's timezone; the UTC date is a day behind Nepal until 05:45. */
  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await tenantTimeZone(this.dynamoDBClient, context));
  }

  /**
   * Create a new bell schedule
   */
  async createBellSchedule(
    schoolId: string,
    createDto: CreateBellScheduleDto,
    context: RequestContext,
  ): Promise<BellScheduleResponseDto> {
    return this.retryOnWriteRace(() => this.createOnce(schoolId, createDto, context));
  }

  private async createOnce(
    schoolId: string,
    createDto: CreateBellScheduleDto,
    context: RequestContext,
  ): Promise<BellScheduleResponseDto> {
    const now = new Date().toISOString();
    const bellScheduleId = uuid();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Validate no overlapping periods within this schedule
    assertPeriodsUsable(createDto.classPeriods);

    await this.assertWithinSchoolHours(client, schoolId, createDto.classPeriods, context, createDto);
    const graded = (createDto.isActive ?? true) && (createDto.gradeLevels?.length ?? 0) > 0;
    const marker = graded ? await this.readWriteMarker(client, schoolId, context) : undefined;
    if (createDto.isActive ?? true) await this.assertNameFree(client, schoolId, context, createDto.bellScheduleName);
    const superseded: BellSchedule[] = [];
    const gradeLevels = await this.assertGradeLevels(client, schoolId, context, {
      gradeLevels: createDto.gradeLevels,
      isDefault: createDto.isDefault ?? false,
      isActive: createDto.isActive ?? true,
      dayType: createDto.dayType ?? 'regular',
      effectiveDate: createDto.effectiveDate,
      endDate: createDto.endDate,
    }, undefined, superseded);
    await assertNotBackdatedSwap(superseded, createDto.effectiveDate, createDto.confirmBackdatedSwap, () => this.today(context));
    assertConfirmedMerge(superseded, gradeLevels, createDto.effectiveDate, createDto.confirmSupersede || createDto.confirmBackdatedSwap);
    const predecessorEnd = dayBefore(createDto.effectiveDate);
    const blocks = await this.resolveClassPeriodRefs(client, schoolId, createDto.classPeriods, context);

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
        classPeriods: blocks as any,
        totalInstructionalTime,
        startTime: createDto.startTime,
        endTime: createDto.endTime,
        ...(gradeLevels.length > 0 && { gradeLevels }),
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

    if (superseded.length > 0) entity.supersededEnds = supersededEndsOf(superseded);
    if (entity.isActive !== false && (entity.dayType ?? 'regular') === 'regular' && (superseded.length > 0 || entity.endDate)) {
      const changes = new Map<string, BellSchedule | null>(superseded.map((o) => [o.bellScheduleId, { ...o, endDate: predecessorEnd }]));
      changes.set(entity.bellScheduleId, entity);
      if (superseded.length > 0) await this.assertKeepsCoverage(client, schoolId, context, changes, createDto.effectiveDate);
      if (entity.endDate) await this.assertKeepsCoverage(client, schoolId, context, changes, dayAfter(entity.endDate));
    }

    // A bell that replaces the default takes the flag over with it.
    const takesDefault = entity.isDefault || superseded.some((o) => o.isDefault);
    if (superseded.length === 0 && entity.isDefault) {
      await this.claimDefault(client, schoolId, entity.entityKey, context, {
        Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' },
      });
    } else if (superseded.length > 0) {
      const table = this.dynamoDBClient.getTableName();
      await this.dynamoDBClient.transactWrite(client, [
        { Put: { TableName: table, Item: { ...entity, isDefault: false }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        ...this.endPredecessors(superseded, predecessorEnd, createDto.effectiveDate, context, now),
        ...(marker ? [this.writeMarkerItem(schoolId, context, marker)] : []),
      ]);
      for (const o of superseded) {
        await this.auditedWrite.emit(context, {
          schoolId, targetEntity: 'BELL_SCHEDULE', targetEntityId: o.bellScheduleId, action: 'update', changes: fieldsOnly(['endDate']),
        });
      }
      if (takesDefault) {
        await this.claimDefault(client, schoolId, entity.entityKey, context, this.setDefaultItem(entity.entityKey, context));
        entity.isDefault = true;
        entity.version = (entity.version ?? 0) + 1;
      }
    } else if (marker) {
      await this.dynamoDBClient.transactWrite(client, [
        { Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        this.writeMarkerItem(schoolId, context, marker),
      ]);
    } else {
      await this.dynamoDBClient.putItem(client, entity);
    }

    this.logger.log(`BellSchedule created: ${bellScheduleId} for school ${schoolId}`);
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'BELL_SCHEDULE',
      targetEntityId: bellScheduleId,
      action: 'create',
      changes: fieldsOnly(Object.keys(createDto)),
    });

    return { ...this.toResponse(entity), ...(superseded.length > 0 && { endedBellScheduleIds: superseded.map((o) => o.bellScheduleId) }) };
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
      confirmSupersede: dto.confirmSupersede,
      confirmBackdatedSwap: dto.confirmBackdatedSwap,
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
   * Every bell schedule of a school (all pages), by name; with `effectiveOn`,
   * only those active and in effect that day (effectiveDate ≤ day ≤ endDate,
   * open-ended when endDate is absent).
   */
  async listBellSchedules(
    schoolId: string,
    context: RequestContext,
    query: { effectiveOn?: string } = {},
  ): Promise<PaginatedResult<BellScheduleResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<BellSchedule>(
      this.dynamoDBClient,
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType',
      { ':entityType': 'BELLSCHEDULE' },
    );
    const effectiveOn = query.effectiveOn;
    const sorted = rows
      .filter((s) => !effectiveOn || bellScheduleInEffect(s, effectiveOn))
      .sort((a, b) => a.bellScheduleName.localeCompare(b.bellScheduleName));

    return { items: sorted.map((s) => this.toResponse(s)), hasMore: false };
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
    return this.retryOnWriteRace(() => this.updateOnce(schoolId, bellScheduleId, updateDto, context));
  }

  private async updateOnce(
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
      updateDto.expectedVersion !== undefined,
    );

    if (!entity) {
      throw new NotFoundException('Bell schedule not found');
    }
    // A page that says which version it read never writes over a later one.
    if (updateDto.expectedVersion !== undefined && updateDto.expectedVersion !== (entity.version ?? 0)) {
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
    }

    let blocks: CreateBellScheduleDto['classPeriods'] | undefined;
    if (updateDto.classPeriods) {
      assertPeriodsUsable(updateDto.classPeriods);
      const stored = new Set((entity.classPeriods ?? []).map((p) => p.classPeriodId).filter((id): id is string => !!id));
      blocks = await this.resolveClassPeriodRefs(client, schoolId, updateDto.classPeriods, context, stored);
    }
    if (updateDto.classPeriods || updateDto.startTime !== undefined || updateDto.endTime !== undefined || updateDto.gradeLevels !== undefined) {
      await this.assertWithinSchoolHours(client, schoolId, updateDto.classPeriods ?? entity.classPeriods ?? [], context, {
        startTime: updateDto.startTime ?? entity.startTime,
        endTime: updateDto.endTime ?? entity.endTime,
        gradeLevels: updateDto.gradeLevels ?? entity.gradeLevels,
      });
    }
    let gradeLevels: string[] | undefined;
    const superseded: BellSchedule[] = [];
    const effectiveDate = updateDto.effectiveDate ?? entity.effectiveDate;
    const gradeFields = ['gradeLevels', 'isDefault', 'isActive', 'dayType', 'effectiveDate', 'endDate'] as const;
    const touchesGrades = gradeFields.some((f) => updateDto[f] !== undefined);
    // #1749: re-opening or moving a bell's end never ends other bells. Only a
    // change to when it starts, what it times, or switching it back on does.
    const startsAnew = updateDto.effectiveDate !== undefined || updateDto.gradeLevels !== undefined
      || updateDto.dayType !== undefined || (updateDto.isActive === true && entity.isActive === false);
    const activeAfter = updateDto.isActive ?? entity.isActive !== false;
    const marker = touchesGrades && activeAfter && (updateDto.gradeLevels ?? entity.gradeLevels ?? []).length > 0
      ? await this.readWriteMarker(client, schoolId, context) : undefined;
    const renamed = updateDto.bellScheduleName !== undefined && updateDto.bellScheduleName.trim().toLowerCase() !== entity.bellScheduleName.trim().toLowerCase();
    if (activeAfter && (renamed || (updateDto.isActive === true && entity.isActive === false))) {
      await this.assertNameFree(client, schoolId, context, updateDto.bellScheduleName ?? entity.bellScheduleName, bellScheduleId);
    }
    if (touchesGrades) {
      gradeLevels = await this.assertGradeLevels(client, schoolId, context, {
        gradeLevels: updateDto.gradeLevels ?? entity.gradeLevels,
        isDefault: updateDto.isDefault ?? entity.isDefault,
        isActive: updateDto.isActive ?? entity.isActive,
        dayType: updateDto.dayType ?? entity.dayType,
        effectiveDate,
        endDate: updateDto.endDate === null ? undefined : updateDto.endDate ?? entity.endDate,
      }, bellScheduleId, startsAnew && (updateDto.dayType ?? entity.dayType ?? 'regular') === 'regular' ? superseded : undefined);
    }
    await assertNotBackdatedSwap(superseded, effectiveDate, updateDto.confirmBackdatedSwap, () => this.today(context));
    assertConfirmedMerge(superseded, gradeLevels ?? entity.gradeLevels ?? [], effectiveDate, updateDto.confirmSupersede || updateDto.confirmBackdatedSwap);
    const predecessorEnd = dayBefore(effectiveDate);

    const ends = typeof updateDto.endDate === 'string' && updateDto.endDate !== entity.endDate;
    if (ends || superseded.length > 0 || updateDto.isActive === false || updateDto.gradeLevels !== undefined
      || updateDto.dayType !== undefined || updateDto.effectiveDate !== undefined) {
      const after: BellSchedule = {
        ...entity,
        ...(ends && { endDate: updateDto.endDate as string }),
        ...(updateDto.isActive !== undefined && { isActive: updateDto.isActive }),
        ...(gradeLevels !== undefined && { gradeLevels }),
        ...(updateDto.dayType !== undefined && { dayType: updateDto.dayType }),
        effectiveDate,
      };
      const changes = new Map<string, BellSchedule | null>(superseded.map((o) => [o.bellScheduleId, { ...o, endDate: predecessorEnd }]));
      changes.set(bellScheduleId, after);
      const today = await this.today(context);
      await this.assertKeepsCoverage(client, schoolId, context, changes, today);
    }

    if (updateDto.isDefault === true && !entity.isDefault) {
      await this.claimDefault(client, schoolId, entity.entityKey, context, this.setDefaultItem(entity.entityKey, context));
      // The claim is itself a write, so the guard below expects the version it left.
      entity.version = (entity.version ?? 0) + 1;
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
    if (blocks !== undefined) {
      updates.push('classPeriods = :classPeriods');
      values[':classPeriods'] = blocks;

      // Recalculate computed fields
      const newTotalInstructionalTime = calculateTotalInstructionalTime(updateDto.classPeriods as any);
      updates.push('totalInstructionalTime = :totalInstructionalTime');
      values[':totalInstructionalTime'] = newTotalInstructionalTime;
      updates.push('periodCount = :periodCount');
      values[':periodCount'] = updateDto.classPeriods.length;
      updates.push('instructionalPeriodCount = :instructionalPeriodCount');
      values[':instructionalPeriodCount'] = instructionalCount(updateDto.classPeriods);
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
    if (updateDto.gradeLevels !== undefined && gradeLevels !== undefined) {
      updates.push('gradeLevels = :gradeLevels');
      values[':gradeLevels'] = gradeLevels;
    }
    if (updateDto.effectiveDate !== undefined) {
      updates.push('effectiveDate = :effectiveDate');
      values[':effectiveDate'] = updateDto.effectiveDate;
    }
    const removes: string[] = [];
    if (updateDto.endDate === null) {
      removes.push('endDate');
    } else if (updateDto.endDate !== undefined) {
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

    if (updates.length === 0 && removes.length === 0) {
      return this.toResponse(updateDto.isDefault === true ? { ...entity, isDefault: true } : entity);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', 'version = if_not_exists(version, :v0) + :v1');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':v0'] = 0;
    values[':v1'] = 1;

    if (superseded.length > 0) {
      updates.push('supersededEnds = :supersededEnds');
      values[':supersededEnds'] = supersededEndsOf(superseded);
    }

    // A write between the read above and this one is refused too.
    const guard = updateDto.expectedVersion === undefined ? undefined : versionGuard(entity);
    if (guard) {
      names['#version'] = 'version';
      Object.assign(values, guard.values);
    }

    const expression = `SET ${updates.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`;
    let updated: BellSchedule;
    if (superseded.length > 0 || marker) {
      const table = this.dynamoDBClient.getTableName();
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: entity.entityKey },
            UpdateExpression: expression,
            ConditionExpression: withGuard('attribute_exists(entityKey)', guard),
            ExpressionAttributeValues: values,
            ...(Object.keys(names).length > 0 && { ExpressionAttributeNames: names }),
          },
        },
        ...this.endPredecessors(superseded, predecessorEnd, effectiveDate, context, values[':updatedAt']),
        ...(marker ? [this.writeMarkerItem(schoolId, context, marker)] : []),
      ]);
      for (const o of superseded) {
        await this.auditedWrite.emit(context, {
          schoolId, targetEntity: 'BELL_SCHEDULE', targetEntityId: o.bellScheduleId, action: 'update', changes: fieldsOnly(['endDate']),
        });
      }
      updated = (await this.dynamoDBClient.getItem<BellSchedule>(client, context.tenantId, entity.entityKey, true))!;
    } else {
      updated = await this.dynamoDBClient.updateItem<BellSchedule>(
        client,
        context.tenantId,
        BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
        expression,
        values,
        guard?.condition,
        Object.keys(names).length > 0 ? names : undefined,
      ).catch((err: unknown) => versionConflictOr(err, guard));
    }

    this.logger.log(`BellSchedule updated: ${bellScheduleId}`);
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'BELL_SCHEDULE',
      targetEntityId: bellScheduleId,
      action: 'update',
      changes: fieldsOnly(Object.keys(updateDto).filter((k) => (updateDto as Record<string, unknown>)[k] !== undefined)),
    });

    return { ...this.toResponse(updated), ...(superseded.length > 0 && { endedBellScheduleIds: superseded.map((o) => o.bellScheduleId) }) };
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

    const today = await this.today(context);
    const reopened = await this.endsToRestore(client, context, entity);
    const changes = new Map<string, BellSchedule | null>(reopened.map((r) => [r.bell.bellScheduleId, { ...r.bell, endDate: r.previousEndDate ?? undefined }]));
    changes.set(bellScheduleId, null);
    await this.assertKeepsCoverage(client, schoolId, context, changes, today);
    const future = await this.dynamoDBClient.firstMatch<CalendarDate>(
      client,
      context.tenantId,
      CalendarDateKeyBuilder.calendarDatesPrefix(schoolId),
      {
        filterExpression: 'bellScheduleId = :bellScheduleId AND #date >= :today',
        expressionAttributeValues: { ':bellScheduleId': bellScheduleId, ':today': today },
        expressionAttributeNames: { '#date': 'date' },
      },
    );
    if (future) {
      throw new ConflictException({
        code: 'BELL_SCHEDULE_IN_USE',
        reason: 'calendar_dates',
        message: 'Calendar dates from today on use this bell schedule. Assign them another schedule first.',
      });
    }

    if (reopened.length > 0) {
      const table = this.dynamoDBClient.getTableName();
      const now = new Date().toISOString();
      await this.dynamoDBClient.transactWrite(client, [
        { Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: entity.entityKey }, ConditionExpression: 'attribute_exists(entityKey)' } },
        ...reopened.map((r) => ({
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: r.bell.entityKey },
            UpdateExpression: r.previousEndDate
              ? 'SET endDate = :prev, updatedAt = :now, updatedBy = :by, version = if_not_exists(version, :v0) + :v1'
              : 'REMOVE endDate SET updatedAt = :now, updatedBy = :by, version = if_not_exists(version, :v0) + :v1',
            ConditionExpression: 'attribute_exists(entityKey) AND endDate = :cur',
            ExpressionAttributeValues: { ':cur': r.bell.endDate, ':now': now, ':by': context.userId, ':v0': 0, ':v1': 1, ...(r.previousEndDate && { ':prev': r.previousEndDate }) },
          },
        })),
      ]);
      for (const r of reopened) {
        await this.auditedWrite.emit(context, {
          schoolId, targetEntity: 'BELL_SCHEDULE', targetEntityId: r.bell.bellScheduleId, action: 'update', changes: fieldsOnly(['endDate']),
        });
      }
      const defaultBell = reopened.find((r) => r.wasDefault);
      if (defaultBell) {
        await this.claimDefault(client, schoolId, defaultBell.bell.entityKey, context, this.setDefaultItem(defaultBell.bell.entityKey, context));
      }
    } else {
      await this.dynamoDBClient.deleteItem(
        client,
        context.tenantId,
        BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId),
      );
    }

    this.logger.log(`BellSchedule deleted: ${bellScheduleId} from school ${schoolId}`);
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'BELL_SCHEDULE',
      targetEntityId: bellScheduleId,
      action: 'delete',
      severity: 'high',
      changes: [],
    });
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
    if (entity.gradeLevels?.length) throw gradedDefault();

    await this.claimDefault(client, schoolId, entity.entityKey, context, this.setDefaultItem(entity.entityKey, context));
    const updated = { ...entity, isDefault: true, updatedBy: context.userId, version: (entity.version ?? 0) + 1 };

    this.logger.log(`BellSchedule set as default: ${bellScheduleId} for school ${schoolId}`);
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'BELL_SCHEDULE',
      targetEntityId: bellScheduleId,
      action: 'update',
      changes: fieldsOnly(['isDefault']),
    });

    return this.toResponse(updated);
  }

  // ============================================
  // Private Helpers
  // ============================================

  /**
   * #1627 item 9 — create and update both check the periods against the
   * school's configured hours. #1638 B3 — a shift is a bell with grades and
   * both its own start and end time: it is checked against those hours
   * instead. A bell without grades (every preset, whose stored hours are just
   * its first and last block) keeps the school's hours, so adding a block past
   * its last one is still allowed.
   */
  private async assertWithinSchoolHours(
    client: DynamoDBDocumentClient,
    schoolId: string,
    classPeriods: Array<{ startTime: string; endTime: string; periodType?: PeriodType; classPeriodName?: string }>,
    context: RequestContext,
    own: { startTime?: string; endTime?: string; gradeLevels?: string[] } = {},
  ): Promise<void> {
    let hoursConfig: SchoolHoursConfig;
    const shift = !!own.gradeLevels?.length && !!own.startTime && !!own.endTime;
    if (shift && own.startTime && own.endTime) {
      if (own.startTime >= own.endTime) {
        throw new BadRequestException({ code: 'BELL_HOURS_INVALID', message: `The bell's start time ${own.startTime} must be before its end time ${own.endTime}` });
      }
      hoursConfig = { startTime: own.startTime, endTime: own.endTime, schoolDays: [], periodDuration: 0 };
    } else {
      const schoolConfig = await this.dynamoDBClient.getItem<SchoolConfiguration>(
        client,
        context.tenantId,
        EntityKeyBuilder.schoolConfig(schoolId),
      );
      if (!schoolConfig) return;
      hoursConfig = {
        startTime: schoolConfig.startTime || '08:00',
        endTime: schoolConfig.endTime || '15:30',
        schoolDays: schoolConfig.schoolDays || [1, 2, 3, 4, 5],
        periodDuration: schoolConfig.periodDuration || 45,
      };
    }
    const periods = classPeriods.map((p, i) => ({
      number: i + 1,
      startTime: p.startTime,
      endTime: p.endTime,
      type: toSchoolHoursPeriodKind(p.periodType),
      label: p.classPeriodName || `Period ${i + 1}`,
    }));
    const hoursErrors = validateBellSchedule(periods, hoursConfig, shift ? 'bell' : 'school');
    if (hoursErrors.length > 0) {
      const whose = shift ? 'its own hours' : 'school hours';
      const classes = periods.filter((p) => p.type === 'class');
      const outside = periods.filter((p) => p.startTime < hoursConfig.startTime || p.endTime > hoursConfig.endTime);
      throw new BadRequestException({
        code: classes.length === 0 ? 'BELL_NO_CLASS_PERIOD' : 'BELL_PERIOD_OUTSIDE_HOURS',
        message: `Bell schedule violates ${whose}: ${hoursErrors.join('; ')}`,
        meta: {
          hoursOf: shift ? 'bell' : 'school',
          startTime: hoursConfig.startTime,
          endTime: hoursConfig.endTime,
          periods: outside.map((p) => ({ classPeriodName: p.label, startTime: p.startTime, endTime: p.endTime })),
        },
      });
    }
  }

  /**
   * #1694 — the bells still checked against the school's hours (no shift of
   * their own) that are active and not ended, whose class blocks would fall
   * outside `hours`. Changing the school's hours must not strand one, or its
   * next edit would be refused.
   */
  async bellsOutsideSchoolHours(
    client: DynamoDBDocumentClient,
    schoolId: string,
    hours: { startTime: string; endTime: string },
    context: RequestContext,
  ): Promise<Array<{ bellScheduleId: string; bellScheduleName: string }>> {
    const today = await this.today(context);
    const bells = await queryEveryPage<BellSchedule>(
      this.dynamoDBClient, client, context.tenantId, BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType', { ':entityType': 'BELLSCHEDULE' },
    );
    const config: SchoolHoursConfig = { ...hours, schoolDays: [], periodDuration: 0 };
    return bells
      .filter((b) => b.isActive !== false && !(b.endDate && b.endDate < today))
      .filter((b) => !(b.gradeLevels?.length && b.startTime && b.endTime))
      .filter((b) => {
        const periods = (b.classPeriods ?? []).map((p, i) => ({
          number: i + 1,
          startTime: p.startTime,
          endTime: p.endTime,
          type: toSchoolHoursPeriodKind(p.periodType),
          label: p.classPeriodName || `Period ${i + 1}`,
        }));
        return periods.some((p) => p.type === 'class') && validateBellSchedule(periods, config).length > 0;
      })
      .map((b) => ({ bellScheduleId: b.bellScheduleId, bellScheduleName: b.bellScheduleName }));
  }

  /**
   * A bell change may not leave a grade the school runs with no regular bell
   * on a school day from `date` (the day after a new end date, else today).
   * Only grades the change itself uncovers are refused, so an existing gap
   * does not block unrelated edits.
   */
  private async assertKeepsCoverage(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
    changes: ReadonlyMap<string, BellSchedule | null>,
    from: string,
  ): Promise<void> {
    const [bells, school, config] = await Promise.all([
      queryEveryPage<BellSchedule>(
        this.dynamoDBClient, client, context.tenantId, BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
        'entityType = :entityType', { ':entityType': 'BELLSCHEDULE' },
      ),
      this.dynamoDBClient.getItem<School>(client, context.tenantId, EntityKeyBuilder.school(schoolId)),
      this.dynamoDBClient.getItem<SchoolConfiguration>(client, context.tenantId, EntityKeyBuilder.schoolConfig(schoolId)),
    ]);
    const grades = school?.enabledGradeLevels ?? [];
    const days = config?.schoolDays ?? [1, 2, 3, 4, 5];
    const changed = bells.filter((b) => !changes.has(b.bellScheduleId))
      .concat([...changes.values()].filter((b): b is BellSchedule => !!b));
    // Coverage only changes where a bell starts or the day after one ends, so
    // checking those dates from `from` on finds a gap a future start leaves.
    const checkpoints = [...new Set([from, ...[...bells, ...changed].flatMap((b) => [b.effectiveDate, b.endDate && dayAfter(b.endDate)])
      .filter((d): d is string => !!d && d > from)])].sort();
    for (const date of checkpoints) {
      const inEffect = (b: CoverageBell) => bellScheduleInEffect(b, date);
      const before = new Set(uncoveredGrades(bells, grades, days, inEffect));
      const uncovered = uncoveredGrades(changed, grades, days, inEffect).filter((g) => !before.has(g));
      if (uncovered.length > 0) throw leavesUncovered(date, uncovered);
    }
  }

  /**
   * #1638 B3/B5 — a bell's grades, deduplicated: grades the school enables
   * (when it lists any); never on the school default, which is school-wide;
   * and no grade shared with another active bell of the same day type whose
   * dates overlap, so a grade's bell on a date is never ambiguous.
   */
  private async assertGradeLevels(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
    bell: { gradeLevels?: string[]; isDefault: boolean; isActive: boolean; dayType: string; effectiveDate: string; endDate?: string },
    selfId?: string,
    supersede?: BellSchedule[],
  ): Promise<string[]> {
    const grades = (bell.gradeLevels ?? []).filter((g, i, all) => all.findIndex((o) => isSameGrade(o, g)) === i);
    if (grades.length === 0) {
      if (supersede && bell.isActive && bell.dayType === 'regular') supersede.push(...await this.bellsMergedInto(client, schoolId, context, bell));
      return [];
    }
    if (bell.isDefault) throw gradedDefault();
    const school = await this.dynamoDBClient.getItem<School>(client, context.tenantId, EntityKeyBuilder.school(schoolId));
    const unknown = school?.enabledGradeLevels?.length ? gradesNotIn(grades, school.enabledGradeLevels) : [];
    if (unknown.length > 0) {
      throw new BadRequestException({ code: 'BELL_UNKNOWN_GRADE', message: `Grades this school does not run: ${unknown.join(', ')}`, meta: { gradeLevels: unknown } });
    }
    if (!bell.isActive) return grades;
    const others = await queryEveryPage<BellSchedule>(
      this.dynamoDBClient, client, context.tenantId, BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType', { ':entityType': 'BELLSCHEDULE' },
    );
    const overlaps = (o: BellSchedule) =>
      (!o.endDate || o.endDate >= bell.effectiveDate) && (!bell.endDate || !o.effectiveDate || o.effectiveDate <= bell.endDate);
    const live = others.filter((o) => o.bellScheduleId !== selfId && o.isActive !== false && o.dayType === bell.dayType);
    const clashes = live.filter((o) => overlaps(o) && (o.gradeLevels ?? []).some((g) => grades.some((mine) => isSameGrade(g, mine))));
    // Bells that start on different days may share grades: from the later
    // start, the later bell times the grades it lists (newest first, see
    // pickEffectiveDefault). That is how a school splits into shifts and
    // merges back. Only two bells starting the same day are ambiguous.
    const clash = clashes.find((o) => (o.effectiveDate ?? '') === bell.effectiveDate);
    if (!clash && supersede) {
      // An earlier bell ends the day before once the bells starting on this
      // day (this one and any created before it) time all of its grades.
      const sameStart = live.filter((o) => o.effectiveDate === bell.effectiveDate).flatMap((o) => o.gradeLevels ?? []);
      const timed = [...grades, ...sameStart];
      supersede.push(...clashes.filter((o) => (o.effectiveDate ?? '') < bell.effectiveDate
        && (o.gradeLevels ?? []).every((g) => timed.some((t) => isSameGrade(g, t)))));
    }
    if (clash) {
      const shared = grades.filter((g) => (clash.gradeLevels ?? []).some((o) => isSameGrade(o, g)));
      throw new ConflictException({
        code: 'BELL_GRADE_CONFLICT',
        message: `${clash.bellScheduleName} already times ${shared.join(', ')} on overlapping dates`,
        meta: { bellScheduleId: clash.bellScheduleId, gradeLevels: shared },
      });
    }
    return grades;
  }

  /**
   * #1717 — two live bells of one school may not share a name (case and
   * surrounding spaces ignored). Ended and switched-off bells free the name.
   */
  private async assertNameFree(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
    name: string,
    selfId?: string,
  ): Promise<void> {
    const wanted = name.trim().toLowerCase();
    const today = await this.today(context);
    const bells = await queryEveryPage<BellSchedule>(
      this.dynamoDBClient, client, context.tenantId, BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType', { ':entityType': 'BELLSCHEDULE' },
    );
    const taken = bells.find((b) => b.bellScheduleId !== selfId && b.isActive !== false && !(b.endDate && b.endDate < today)
      && (b.bellScheduleName ?? '').trim().toLowerCase() === wanted);
    if (taken) {
      throw new ConflictException({
        code: 'BELL_NAME_TAKEN',
        message: `This school already has a bell named ${taken.bellScheduleName}`,
        meta: { bellScheduleId: taken.bellScheduleId },
      });
    }
  }

  /**
   * #1729 — graded bell writes move a per-school version row in the same
   * transaction, so two writes that both passed the grade-clash check cannot
   * both commit: the second fails its condition and re-runs the check.
   */
  private async readWriteMarker(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<WriteMarker> {
    const row = await this.dynamoDBClient.getItem<{ entityType?: string; version?: number }>(client, context.tenantId, bellWriteMarkerKey(schoolId), true);
    return { version: row?.entityType === BELL_WRITE_MARKER && typeof row.version === 'number' ? row.version : undefined };
  }

  private writeMarkerItem(schoolId: string, context: RequestContext, marker: WriteMarker): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Put: {
        TableName: this.dynamoDBClient.getTableName(),
        Item: {
          tenantId: context.tenantId,
          entityKey: bellWriteMarkerKey(schoolId),
          entityType: BELL_WRITE_MARKER,
          version: (marker.version ?? 0) + 1,
          updatedAt: new Date().toISOString(),
        },
        ConditionExpression: marker.version === undefined ? 'attribute_not_exists(entityKey)' : 'version = :markerVersion',
        ...(marker.version !== undefined && { ExpressionAttributeValues: { ':markerVersion': marker.version } }),
      },
    };
  }

  private async retryOnWriteRace<T>(write: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await write();
      } catch (err) {
        if (!isWriteRace(err)) throw err;
        if (attempt >= WRITE_ATTEMPTS) {
          throw new ConflictException({ code: 'BELL_WRITE_CONTENDED', message: 'Another bell change for this school landed at the same time. Retry.' });
        }
      }
    }
  }

  /**
   * #1762 — the bells a confirmed swap ended, still ending the day before this
   * bell starts, so deleting this bell can give them their old end back. A bell
   * someone has changed since keeps what it has.
   */
  private async endsToRestore(client: DynamoDBDocumentClient, context: RequestContext, entity: BellSchedule) {
    const recorded = entity.supersededEnds ?? [];
    if (recorded.length === 0) return [];
    const swapEnd = dayBefore(entity.effectiveDate);
    const rows = await Promise.all(recorded.map(async (r) => ({
      r,
      bell: await this.dynamoDBClient.getItem<BellSchedule>(client, context.tenantId, BellScheduleKeyBuilder.bellSchedule(entity.schoolId, r.bellScheduleId)),
    })));
    return rows.flatMap(({ r, bell }) => bell && bell.endDate === swapEnd
      ? [{ bell, previousEndDate: r.previousEndDate, wasDefault: r.wasDefault === true }]
      : []);
  }

  /** Transaction items that end each superseded bell the day before its successor starts. */
  private endPredecessors(superseded: BellSchedule[], end: string, start: string, context: RequestContext, now: string) {
    const table = this.dynamoDBClient.getTableName();
    return superseded.map((o) => ({
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: o.entityKey },
        UpdateExpression: 'SET endDate = :end, updatedAt = :now, updatedBy = :by, version = if_not_exists(version, :v0) + :v1',
        ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(endDate) OR endDate >= :start)',
        ExpressionAttributeValues: { ':end': end, ':start': start, ':now': now, ':by': context.userId, ':v0': 0, ':v1': 1 },
      },
    }));
  }

  /**
   * A school-wide bell that starts later replaces what ran before it: the
   * shifts and the earlier school-wide bells of its day type that started
   * earlier and still run on its first day end the day before (#1733).
   */
  private async bellsMergedInto(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
    bell: { dayType: string; effectiveDate: string },
  ): Promise<BellSchedule[]> {
    const others = await queryEveryPage<BellSchedule>(
      this.dynamoDBClient, client, context.tenantId, BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType', { ':entityType': 'BELLSCHEDULE' },
    );
    return others.filter((o) => o.isActive !== false && o.dayType === bell.dayType
      && (o.effectiveDate ?? '') < bell.effectiveDate && (!o.endDate || o.endDate >= bell.effectiveDate));
  }

  /**
   * #1638 B1 — the blocks as stored, each class block carrying the ClassPeriod
   * it times (see `withResolvedClassPeriods`). An explicit `classPeriodId` must
   * name one of the school's ClassPeriods, except one the schedule already
   * stored (`stored`), whose ClassPeriod may have been deleted since: that one
   * is dropped and the block resolved again.
   */
  private async resolveClassPeriodRefs<T extends { classPeriodId?: string }>(
    client: DynamoDBDocumentClient,
    schoolId: string,
    classPeriods: T[],
    context: RequestContext,
    stored: ReadonlySet<string> = new Set(),
  ): Promise<T[]> {
    const ids = classPeriods.map((p) => p.classPeriodId).filter((id): id is string => !!id);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException({ code: 'BELL_PERIOD_DUPLICATE_CLASS_PERIOD', message: 'Two blocks name the same class period' });
    }
    const existing = await queryEveryPage<ClassPeriodEntity>(
      this.dynamoDBClient, client, context.tenantId, ClassPeriodKeyBuilder.classPeriodsPrefix(schoolId),
      'entityType = :entityType', { ':entityType': 'CLASSPERIOD' },
    );
    const known = new Set(existing.map((c) => c.periodId));
    const unknown = ids.filter((id) => !known.has(id) && !stored.has(id)).length;
    if (unknown > 0) {
      throw new BadRequestException({
        code: 'BELL_PERIOD_UNKNOWN_CLASS_PERIOD',
        message: `${unknown} block(s) name a class period this school does not have`,
      });
    }
    const kept = classPeriods.map((p) => {
      if (!p.classPeriodId || known.has(p.classPeriodId)) return p;
      const copy = { ...p };
      delete copy.classPeriodId;
      return copy;
    });
    return withResolvedClassPeriods(kept as never, existing) as unknown as T[];
  }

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
        UpdateExpression: 'SET isDefault = :false, updatedAt = :now, version = if_not_exists(version, :v0) + :v1',
        ExpressionAttributeValues: { ':false': false, ':now': new Date().toISOString(), ':v0': 0, ':v1': 1 },
      },
    });
  }

  private setDefaultItem(entityKey: string, context: RequestContext): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: 'SET isDefault = :true, updatedAt = :now, updatedBy = :by, version = if_not_exists(version, :v0) + :v1',
        ExpressionAttributeValues: { ':true': true, ':now': new Date().toISOString(), ':by': context.userId, ':v0': 0, ':v1': 1 },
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
      version: entity.version,
      schoolId: entity.schoolId,
      tenantId: entity.tenantId,
      bellScheduleName: entity.bellScheduleName,
      alternateDayName: entity.alternateDayName,
      totalInstructionalTime: entity.totalInstructionalTime,
      dayType: entity.dayType as BellScheduleResponseDto['dayType'],
      classPeriods: entity.classPeriods as any,
      startTime: entity.startTime,
      endTime: entity.endTime,
      ...(entity.gradeLevels?.length && { gradeLevels: entity.gradeLevels }),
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

const BELL_WRITE_MARKER = 'BELL_WRITE_MARKER';
const WRITE_ATTEMPTS = 3;
const bellWriteMarkerKey = (schoolId: string) => `SCHOOL#${schoolId}#HOLDER#BELL_WRITES`;
interface WriteMarker { version?: number }

/** A graded bell write lost to a concurrent one (the marker's condition failed, or the transaction collided). */
function isWriteRace(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string; Item?: Record<string, unknown> }> };
  if (e?.name !== 'TransactionCanceledException') return false;
  const codes = (e.CancellationReasons ?? []).map((r) => r?.Code ?? 'None').filter((c) => c !== 'None');
  return codes.length > 0 && codes.every((c) => c === 'ConditionalCheckFailed' || c === 'TransactionConflict')
    && (e.CancellationReasons ?? []).at(-1)?.Code !== 'None';
}

/**
 * #1727 — a swap whose successor starts before today would end its
 * predecessors in the past and rewrite the day profiles of days that already
 * ran. It needs the caller's explicit confirmation.
 */
async function assertNotBackdatedSwap(superseded: BellSchedule[], effectiveDate: string, confirmed: boolean | undefined, today: () => Promise<string>): Promise<void> {
  if (superseded.length === 0 || confirmed || effectiveDate >= await today()) return;
  throw new ConflictException({
    code: 'BELL_BACKDATED_SWAP',
    message: `This bell starts on ${effectiveDate}, before today, so it would end ${superseded.map((o) => o.bellScheduleName).join(', ')} in the past. Confirm the backdated change to go ahead.`,
    meta: { effectiveDate, bellScheduleIds: superseded.map((o) => o.bellScheduleId) },
  });
}

/**
 * #1749 — a school-wide bell replaces what runs before it (#1733), shifts
 * included: that is how a school merges its shifts back. Ending another
 * school-wide bell is the expected swap; ending bells with grades is not
 * something a caller should do by accident, so it needs confirmation.
 */
function assertConfirmedMerge(superseded: BellSchedule[], gradeLevels: string[], effectiveDate: string, confirmed?: boolean): void {
  if (confirmed || gradeLevels.length > 0 || !superseded.some((o) => (o.gradeLevels ?? []).length > 0)) return;
  throw new ConflictException({
    code: 'BELL_SUPERSEDES',
    message: `This school-wide bell starts on ${effectiveDate} and would end ${superseded.map((o) => o.bellScheduleName).join(', ')} on ${dayBefore(effectiveDate)}. Confirm to replace them.`,
    meta: { effectiveDate, endDate: dayBefore(effectiveDate), bellScheduleIds: superseded.map((o) => o.bellScheduleId) },
  });
}

const gradedDefault = () =>
  new BadRequestException({ code: 'BELL_DEFAULT_HAS_GRADES', message: 'The school default is school-wide: a bell with grades cannot be the default' });

function leavesUncovered(date: string, uncovered: string[]): ConflictException {
  return new ConflictException({
    code: 'BELL_LEAVES_GRADES_UNCOVERED',
    message: uncovered.includes('*')
      ? `From ${date} no bell would time this school's days. Add or extend another bell first.`
      : `From ${date} grades ${uncovered.join(', ')} would have no bell. Add or extend a bell for them first.`,
    meta: { date, gradeLevels: uncovered.filter((g) => g !== '*') },
  });
}
