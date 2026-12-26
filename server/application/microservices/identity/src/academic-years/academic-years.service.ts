/**
 * Academic Years Service - Academic year management for Identity Service
 */

import {
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { v4 as uuid, v5 as uuidv5 } from 'uuid';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { tenantTimeZone } from '../common/services/tenant-time-zone';
import { academicFlag, flaggedRefusal, localIsoDate } from '@app/common-utils';
import { queryEveryPage } from '../common/services/query-pages';
import { claimSingleHolder } from '../common/services/single-holder';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { AcademicSessionService } from '../schools/academic-session.service';
import { AcademicsTermUsageReaderService } from '../common/services/academics-term-usage-reader.service';
import {
  AcademicYear,
  GradingPeriod,
  Holiday,
  createAcademicYearEntity,
  createGradingPeriodEntity,
  createHolidayEntity,
} from '../common/entities/academic-year.entity';
import {
  CalendarDate,
  CalendarDateKeyBuilder,
  createCalendarDateEntity,
  getDayOfWeek,
  isWeekend as isWeekendDate,
} from '../common/entities/calendar-date.entity';
import type { CalendarEvent } from '../common/entities/calendar-date.entity';
import type { WorkspaceSettings } from '../common/entities/workspace-settings.entity';
import {
  BellSchedule,
  BellScheduleKeyBuilder,
  createBellScheduleEntity,
  type DayOfWeek,
} from '../common/entities/bell-schedule.entity';
import { resolveSchoolDayNames } from '../common/utils/school-week';
import {
  assertValidHolidaySeedProvenance,
  computeHolidayFingerprint,
  isHolidayOperatorEdited,
} from '../common/utils/holiday-seed-provenance';

/**
 * Deterministic UUIDv5 namespace for RO-01a academic-year rollover entities.
 * Ensures concurrent rollover requests derive identical targetYearId, termId,
 * sessionId, and bellScheduleId so DynamoDB conditional puts (`attribute_not_exists`)
 * deduplicate cleanly without producing duplicate records (R1).
 */
export const ROLLOVER_UUID_NAMESPACE = uuidv5('edforge.academic-year.rollover', uuidv5.DNS);

export function rolloverTargetYearId(schoolId: string, sourceYearId: string): string {
  return uuidv5(`${schoolId}:${sourceYearId}:rollover`, ROLLOVER_UUID_NAMESPACE);
}

export function rolloverTermId(targetYearId: string, sequence: number): string {
  return uuidv5(`${targetYearId}:term:${sequence}`, ROLLOVER_UUID_NAMESPACE);
}

export function rolloverSessionId(targetYearId: string, sequence: number): string {
  return uuidv5(`${targetYearId}:session:${sequence}`, ROLLOVER_UUID_NAMESPACE);
}

export function rolloverBellScheduleId(targetYearId: string, sourceBellScheduleId: string): string {
  return uuidv5(`${targetYearId}:bell:${sourceBellScheduleId}`, ROLLOVER_UUID_NAMESPACE);
}

export type ExamOverlapWarningCode =
  | 'EXAM_OVERLAPS_HOLIDAY'
  | 'EXAM_OVERLAPS_BREAK'
  | 'EXAM_OVERLAPS_BLOCK'
  | 'EXAM_OVERLAPS_CLOSURE';

/**
 * Sprint S2.1 + Gate 1 CF-04 — non-blocking warning surfaced on
 * createGradingPeriod / updateGradingPeriod when the exam window overlaps
 * existing holidays, breaks, multi-day blocks, or school closures.
 */
export interface HolidayOverlapWarning {
  code: ExamOverlapWarningCode;
  date: string;
  holidayName: string;
  label?: string;
  eventType?: string;
  blockId?: string;
}

const sameName = (a: string | undefined, b: string | undefined) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

type GradingPeriodWithWarnings = GradingPeriodResponseDto & {
  warnings?: HolidayOverlapWarning[];
};
import {
  EntityKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import type {
  CreateAcademicYearDto,
  UpdateAcademicYearDto,
  UpdateAcademicYearStatusDto,
  AcademicYearResponseDto,
  RolloverAcademicYearDto,
  RolloverAcademicYearResponseDto,
  RolloverTermPlan,
  RolloverBellSchedulePlan,
  CreateGradingPeriodDto,
  UpdateGradingPeriodDto,
  GradingPeriodResponseDto,
  CreateHolidayDto,
  HolidayResponseDto,
  HolidayProposedChange,
  TermType,
  TermDescriptor,
} from '@aibrains/shared-types';
import {
  parseBsDate,
  gregorianToBs,
  isValidStatusTransition,
  getNextValidStatuses,
  mapAdDateToNextBsYear,
  mapAdDateToNextGregorianYear,
} from '@aibrains/shared-types';

@Injectable()
export class AcademicYearsService {
  private readonly logger = new Logger(AcademicYearsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
    @Optional() @Inject(forwardRef(() => AcademicSessionService))
    private readonly academicSessionService?: AcademicSessionService,
    @Optional()
    private readonly termUsageReader?: AcademicsTermUsageReaderService,
  ) {}

  // ============================================
  // Academic Year Operations
  // ============================================

  /**
   * Create a new academic year
   */
  async createAcademicYear(
    schoolId: string,
    createDto: CreateAcademicYearDto,
    context: RequestContext
  ): Promise<AcademicYearResponseDto> {
    const now = new Date().toISOString();
    const yearId = uuid();

    // BS-date handling (P0.11): when the caller supplies startDateBS/endDateBS
    // but not startDate/endDate, convert BS → AD. When both are present, AD is
    // canonical — log if they disagree but trust AD.
    let startDate = createDto.startDate;
    let endDate = createDto.endDate;
    const startDateBS = (createDto as any).startDateBS as string | undefined;
    const endDateBS = (createDto as any).endDateBS as string | undefined;
    try {
      if (!startDate && startDateBS) startDate = parseBsDate(startDateBS);
      if (!endDate && endDateBS) endDate = parseBsDate(endDateBS);
    } catch (e: any) {
      throw new BadRequestException(`Invalid Bikram Sambat date: ${e.message}`);
    }
    if (!startDate || !endDate) {
      throw new BadRequestException(
        'startDate/endDate required (either Gregorian or startDateBS/endDateBS)',
      );
    }

    // Validate dates
    if (new Date(endDate) <= new Date(startDate)) {
      throw new BadRequestException('End date must be after start date');
    }

    // #1723 — a retried year setup finds its year: same name and dates.
    const sameYear = (await this.yearRows(
      await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken), schoolId, context, true,
    )).find((y) => y.startDate === startDate && y.endDate === endDate && sameName(y.name, createDto.name));
    if (sameYear) return { ...(await this.yearResponse(sameYear, context)), alreadyExisted: true };

    // S0.12: reject AYs with date ranges that overlap an existing AY for
    // this school. Two AYs can have OVERLAPPING STATUSES during the
    // cross-year transition window (see Part C of the sprint plan) — but
    // the calendar date ranges themselves must be disjoint.
    await this.validateNoDateRangeOverlap(
      schoolId,
      startDate,
      endDate,
      undefined,
      context,
    );

    // Sprint C4-followup (Saraswati activation block, 2026-05-18) — resolve
    // the `isCurrent` default. Two paths:
    //   1. Operator explicitly passed `setAsCurrent: true` → honor it (the
    //      other current AY is cleared in the same transaction, claimCurrent).
    //   2. Operator passed `setAsCurrent: false` or omitted it → check if any
    //      AY is currently flagged. If none, auto-promote this one to current.
    //
    // Why: without auto-promote, the operator-driven AY create flow lands a
    // school with N AYs all `isCurrent: false`. Every downstream call to
    // `/schools/:id/academic-years/current` returns 404 NO_CURRENT_AY, which
    // silently breaks dashboards / attendance / etc. The activation gate
    // doesn't detect this (it counts `status='active'`, not `isCurrent`).
    //
    // Saraswati pilot hit this on 2026-05-18 — single AY existed with
    // `status='active' isCurrent=false`. Operator had no way to know they
    // needed to click the ⭐ button. Auto-promote eliminates the trap for the
    // common case (first AY of a school) without overriding explicit operator
    // intent (the rare case of intentionally creating a non-current planning
    // AY survives — operator just has to pass `setAsCurrent: false` AND
    // already have a current AY).
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // An omitted calendarType inherits the SCHOOL's configured academicCalendarType
    // (archetype/country-derived — PABSON/NPL → 'annual'), NOT a hardcoded US
    // 'semester'. AcademicYear.calendarType is the authoritative calendar-type
    // source (S0.2), so defaulting a PABSON year to 'semester' would mis-describe
    // its term structure for reporting. 'semester' is only the last-resort fallback
    // for a legacy school with no CONFIG row. (The create schema leaves an omitted
    // calendarType undefined — `.optional()` defeats its `.default('semester')` —
    // so this `||` chain is reached, unlike the masked-default class it mirrors.)
    type AyCalendarType = NonNullable<typeof createDto.calendarType>;
    const schoolConfig = await this.dynamoDBClient.getItem<{ academicCalendarType?: AyCalendarType }>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolConfig(schoolId),
    );
    const resolvedCalendarType = createDto.calendarType || schoolConfig?.academicCalendarType || 'semester';

    const academicYear = createAcademicYearEntity(
      context.tenantId,
      schoolId,
      yearId,
      {
        name: createDto.name,
        shortName: createDto.shortName,
        startDate,
        endDate,
        // Persist BS display hints when provided; callers can recompute from
        // startDate/endDate via `gregorianToBs` if absent.
        startDateBS: startDateBS,
        endDateBS: endDateBS,
        status: 'planning',
        isCurrent: true,
        calendarType: resolvedCalendarType,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    // ACAD-7.B09 (#1293): setAsCurrent replaces the current year; otherwise
    // the year becomes current only when no year of the school is (the
    // auto-promote of the first year, see above).
    const claim = await this.claimCurrent(client, schoolId, academicYear.entityKey, context, {
      Put: { TableName: this.dynamoDBClient.getTableName(), Item: academicYear, ConditionExpression: 'attribute_not_exists(entityKey)' },
    }, createDto.setAsCurrent !== true);
    const resolvedIsCurrent = claim === 'claimed';
    if (!resolvedIsCurrent) {
      academicYear.isCurrent = false;
      await this.dynamoDBClient.putItem(client, academicYear, 'attribute_not_exists(entityKey)');
    } else if (createDto.setAsCurrent !== true) {
      this.logger.log(`Auto-promoted academic year ${yearId} to isCurrent=true (school ${schoolId} had no current AY)`);
    }

    this.logger.log(`Academic year created: ${academicYear.name} (${yearId}) for school ${schoolId}`);

    // Sprint S2.3 — audit AcademicYear create. Captures the boundary
    // identification (name + date range + calendarType) so compliance
    // reviewers can answer "when was this AY first created and by whom?"
    // without having to read DDB rows directly.
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'ACADEMIC_YEAR',
      targetEntityId: yearId,
      action: 'create',
      changes: [
        { field: 'name', oldValue: null, newValue: createDto.name },
        { field: 'startDate', oldValue: null, newValue: startDate },
        { field: 'endDate', oldValue: null, newValue: endDate },
        { field: 'calendarType', oldValue: null, newValue: resolvedCalendarType },
        { field: 'isCurrent', oldValue: null, newValue: resolvedIsCurrent },
        ...(startDateBS ? [{ field: 'startDateBS', oldValue: null, newValue: startDateBS }] : []),
        ...(endDateBS ? [{ field: 'endDateBS', oldValue: null, newValue: endDateBS }] : []),
      ],
    });

    return this.yearResponse(academicYear, context);
  }

  /**
   * Get academic year by ID
   */
  async getAcademicYear(
    schoolId: string,
    yearId: string,
    context: RequestContext
  ): Promise<AcademicYearResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const year = await this.dynamoDBClient.getItem<AcademicYear>(
      client,
      context.tenantId,
      EntityKeyBuilder.academicYear(schoolId, yearId)
    );

    if (!year) {
      throw new NotFoundException('Academic year not found');
    }

    return this.yearResponse(year, context);
  }

  /**
   * Get current academic year for school.
   *
   * S0.1: Strictly honors `isCurrent`. Returns 404 with structured
   * `errorCode: NO_CURRENT_AY` when no year has the flag set. The prior
   * implementation matched on `status === 'active'`, which silently
   * masked the missing flag and produced surprising data — see evidence
   * §4.2 in docs/saraswati-academic-setup-evidence.md.
   */
  async getCurrentAcademicYear(
    schoolId: string,
    context: RequestContext
  ): Promise<AcademicYearResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const current = (await this.yearRows(client, schoolId, context)).find(y => y.isCurrent === true);

    if (!current) {
      throw new NotFoundException({
        message:
          'No academic year is marked as current for this school. ' +
          'Use PUT /schools/:schoolId/academic-years/:yearId/set-current to designate one.',
        errorCode: 'NO_CURRENT_AY',
        details: { schoolId },
      });
    }

    return this.yearResponse(current, context);
  }

  /**
   * List academic years for a school
   */
  async listAcademicYears(
    schoolId: string,
    context: RequestContext,
    limit: number = 20
  ): Promise<PaginatedResult<AcademicYearResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // Terms and holidays share the SCHOOL#…#YEAR# prefix, so a plain Limit
    // read returned fewer years than exist.
    const result = await this.dynamoDBClient.queryFilled<AcademicYear>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#YEAR#`,
      {
        filterExpression: 'entityType = :entityType',
        expressionAttributeValues: { ':entityType': 'ACADEMIC_YEAR' },
        limit,
      },
    );

    const showBs = await this.showsBsDates(context);
    return { ...result, items: result.items.map(y => this.toAcademicYearResponse(y, showBs)) };
  }

  /**
   * Update academic year
   */
  async updateAcademicYear(
    schoolId: string,
    yearId: string,
    updateDto: UpdateAcademicYearDto,
    context: RequestContext
  ): Promise<AcademicYearResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const year = await this.dynamoDBClient.getItem<AcademicYear>(
      client,
      context.tenantId,
      EntityKeyBuilder.academicYear(schoolId, yearId)
    );

    if (!year) {
      throw new NotFoundException('Academic year not found');
    }

    // S0.12: if either start or end date is changing, validate the resulting
    // range against existing AYs (excluding this one). Also re-validate the
    // start<end invariant for the post-update pair, since the prior code
    // could silently let an inverted range through if only one side changed.
    if (updateDto.startDate || updateDto.endDate) {
      const effectiveStart = updateDto.startDate ?? year.startDate;
      const effectiveEnd = updateDto.endDate ?? year.endDate;
      if (new Date(effectiveEnd) <= new Date(effectiveStart)) {
        throw new BadRequestException('End date must be after start date');
      }
      await this.validateNoDateRangeOverlap(
        schoolId,
        effectiveStart,
        effectiveEnd,
        yearId,
        context,
      );
    }

    const dropped = datesLeftOutside(year.startDate, year.endDate, updateDto.startDate ?? year.startDate, updateDto.endDate ?? year.endDate, localIsoDate(await tenantTimeZone(this.dynamoDBClient, context)));
    if (dropped.length > 0 && this.termUsageReader) {
      const first = await this.termUsageReader.firstAttendanceDate(context.tenantId, schoolId, dropped);
      if (first) {
        throw new ConflictException({
          code: 'ACADEMIC_YEAR_HAS_ATTENDANCE',
          message: `Attendance is recorded on ${first}, which would fall outside the year. Keep the year around its attendance.`,
          meta: { date: first },
        });
      }
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];

    if (updateDto.name) {
      updates.push('#name = :name');
      values[':name'] = updateDto.name;
      if (updateDto.name !== year.name) {
        changes.push({ field: 'name', oldValue: year.name, newValue: updateDto.name });
      }
    }
    if (updateDto.shortName !== undefined) {
      updates.push('shortName = :shortName');
      values[':shortName'] = updateDto.shortName;
      if (updateDto.shortName !== year.shortName) {
        changes.push({ field: 'shortName', oldValue: year.shortName ?? null, newValue: updateDto.shortName });
      }
    }
    if (updateDto.startDate) {
      updates.push('startDate = :startDate');
      values[':startDate'] = updateDto.startDate;
      if (updateDto.startDate !== year.startDate) {
        changes.push({ field: 'startDate', oldValue: year.startDate, newValue: updateDto.startDate });
      }
    }
    if (updateDto.endDate) {
      updates.push('endDate = :endDate');
      values[':endDate'] = updateDto.endDate;
      if (updateDto.endDate !== year.endDate) {
        changes.push({ field: 'endDate', oldValue: year.endDate, newValue: updateDto.endDate });
      }
    }
    if (updateDto.calendarType) {
      updates.push('calendarType = :calendarType');
      values[':calendarType'] = updateDto.calendarType;
      if (updateDto.calendarType !== year.calendarType) {
        changes.push({ field: 'calendarType', oldValue: year.calendarType, newValue: updateDto.calendarType });
      }
    }

    if (updates.length === 0) {
      return this.yearResponse(year, context);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;

    const updatedYear = await this.dynamoDBClient.updateItem<AcademicYear>(
      client,
      context.tenantId,
      EntityKeyBuilder.academicYear(schoolId, yearId),
      `SET ${updates.join(', ')}`,
      values,
      undefined,
      { '#version': 'version', ...(updateDto.name ? { '#name': 'name' } : {}) }
    );

    if (changes.length > 0) {
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'ACADEMIC_YEAR',
        targetEntityId: yearId,
        action: 'update',
        changes,
      });
    }

    this.logger.log(`Academic year updated: ${yearId}`);

    return this.yearResponse(updatedYear, context);
  }

  /**
   * B2 / CF-07 — server-stamped-only marker recording that year-end enrollment
   * closure completed cleanly. Callable exclusively via InternalAcademicYearsController
   * (InternalApiKeyGuard), never through client PUT /academic-years/:yearId.
   */
  async markEnrollmentsClosed(
    schoolId: string,
    yearId: string,
    closedAt: string,
    context: RequestContext,
  ): Promise<AcademicYearResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const year = await this.dynamoDBClient.getItem<AcademicYear>(
      client,
      context.tenantId,
      EntityKeyBuilder.academicYear(schoolId, yearId),
    );
    if (!year) {
      throw new NotFoundException('Academic year not found');
    }

    const updatedYear = await this.dynamoDBClient.updateItem<AcademicYear>(
      client,
      context.tenantId,
      EntityKeyBuilder.academicYear(schoolId, yearId),
      'SET enrollmentsClosedAt = :closedAt, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc',
      {
        ':closedAt': closedAt,
        ':updatedAt': new Date().toISOString(),
        ':updatedBy': context.userId,
        ':inc': 1,
      },
      undefined,
      { '#version': 'version' },
    );

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'ACADEMIC_YEAR',
      targetEntityId: yearId,
      action: 'update',
      changes: [
        {
          field: 'enrollmentsClosedAt',
          oldValue: year.enrollmentsClosedAt ?? null,
          newValue: closedAt,
        },
      ],
    });

    this.logger.log(`Academic year ${yearId} marked enrollmentsClosedAt=${closedAt}`);
    return this.yearResponse(updatedYear, context);
  }

  /**
   * Update academic year status.
   *
   * CF-07: enforces `VALID_STATUS_TRANSITIONS` (`planning → active → completed → archived`)
   * and requires enrollments to be closed (`enrollmentsClosedAt`) before transitioning to
   * `completed`. Both guards can be bypassed only by TenantAdmin with `override: true`
   * and a non-empty `overrideReason`, recorded in a high-severity audit row.
   */
  async updateAcademicYearStatus(
    schoolId: string,
    yearId: string,
    updateDto: UpdateAcademicYearStatusDto,
    context: RequestContext
  ): Promise<AcademicYearResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const year = await this.dynamoDBClient.getItem<AcademicYear>(
      client,
      context.tenantId,
      EntityKeyBuilder.academicYear(schoolId, yearId)
    );

    if (!year) {
      throw new NotFoundException('Academic year not found');
    }

    let usedOverride = false;
    const trimmedReason = updateDto.overrideReason?.trim();

    if (updateDto.status !== year.status) {
      const isInvalidTransition = !isValidStatusTransition(year.status, updateDto.status);
      const needsEnrollmentClose =
        updateDto.status === 'completed' && !year.enrollmentsClosedAt;

      if (isInvalidTransition || needsEnrollmentClose) {
        if (updateDto.override === true) {
          if (context.globalRole !== 'TenantAdmin') {
            throw new ForbiddenException({
              code: 'OVERRIDE_FORBIDDEN',
              errorCode: 'OVERRIDE_FORBIDDEN',
              message: 'Only TenantAdmin can override academic year status transition guards.',
            });
          }
          if (!trimmedReason || trimmedReason.length < 5) {
            throw new BadRequestException({
              code: 'OVERRIDE_REASON_REQUIRED',
              errorCode: 'OVERRIDE_REASON_REQUIRED',
              message: 'An overrideReason of at least 5 characters is required when overriding a year status transition.',
            });
          }
          usedOverride = true;
        } else if (isInvalidTransition) {
          const allowed = getNextValidStatuses(year.status);
          throw new BadRequestException({
            code: 'INVALID_YEAR_STATUS_TRANSITION',
            errorCode: 'INVALID_YEAR_STATUS_TRANSITION',
            message:
              `Invalid academic year status transition from "${year.status}" to "${updateDto.status}". ` +
              `Allowed next statuses: ${allowed.join(', ') || 'none'}.`,
            details: {
              from: year.status,
              to: updateDto.status,
              allowedNextStatuses: allowed,
            },
          });
        } else {
          throw new BadRequestException({
            code: 'YEAR_ENROLLMENTS_NOT_CLOSED',
            errorCode: 'YEAR_ENROLLMENTS_NOT_CLOSED',
            message:
              'Close enrollments for this academic year before marking it completed, ' +
              'or supply override: true with an overrideReason.',
            details: {
              schoolId,
              yearId,
              enrollmentsClosedAt: null,
            },
          });
        }
      }
    }

    // Restrict auto-promote / workspace-lock side effects strictly to planning → active
    // (never fire them on an override completed → active reopen).
    const isPlanningToActive =
      year.status === 'planning' && updateDto.status === 'active';
    // #1569 BA3: a repeat of an active → active write retries a lock that failed.
    const ensuresLock = isPlanningToActive || (year.status === 'active' && updateDto.status === 'active');

    if (isPlanningToActive) {
      await this.assertFirstYearOpenAllowed(client, schoolId, yearId, context);
    }

    let updatedYear: AcademicYear;
    try {
      updatedYear = await this.dynamoDBClient.updateItem<AcademicYear>(
        client,
        context.tenantId,
        EntityKeyBuilder.academicYear(schoolId, yearId),
        'SET #status = :status, updatedAt = :updatedAt, updatedBy = :updatedBy',
        {
          ':status': updateDto.status,
          ':expectedStatus': year.status,
          ':updatedAt': new Date().toISOString(),
          ':updatedBy': context.userId,
        },
        '#status = :expectedStatus',
        { '#status': 'status' }
      );
    } catch (err: any) {
      if (err?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException({
          code: 'ACADEMIC_YEAR_STATUS_CONFLICT',
          errorCode: 'ACADEMIC_YEAR_STATUS_CONFLICT',
          message: `Academic year ${yearId} status changed concurrently; retry with the current status.`,
        });
      }
      throw err;
    }

    this.logger.log(`Academic year ${yearId} status updated to ${updateDto.status}`);

    const autoPromoteEnabled =
      process.env.AY_AUTO_PROMOTE_ON_ACTIVATE !== 'false';
    let autoPromoted = false;
    if (isPlanningToActive && autoPromoteEnabled && !year.isCurrent) {
      let claim: 'claimed' | 'held' | 'failed';
      try {
        claim = await this.claimCurrent(client, schoolId, year.entityKey, context, this.setCurrentItem(year.entityKey, context), true);
      } catch (err: any) {
        this.logger.error(`Auto-promote on year ${yearId} failed: ${err.message ?? err}`);
        claim = 'failed';
      }
      if (claim === 'claimed') {
        autoPromoted = true;
        updatedYear.isCurrent = true;
        this.logger.log(
          `Auto-promoted academic year ${yearId} to isCurrent=true ` +
            `(planning→active on school ${schoolId} with no other current AY)`,
        );
      } else {
        this.logger.log(
          `Auto-promote on year ${yearId} skipped — another AY already current.`,
        );
      }
    }

    const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [
      { field: 'status', oldValue: year.status, newValue: updateDto.status },
    ];
    if (autoPromoted) {
      changes.push({ field: 'isCurrent', oldValue: false, newValue: true });
    }
    if (usedOverride) {
      changes.push({ field: 'override', oldValue: false, newValue: true });
    }
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'ACADEMIC_YEAR',
      targetEntityId: yearId,
      action: 'status_change',
      severity: usedOverride ? 'high' : 'normal',
      ...(usedOverride && trimmedReason ? { reason: trimmedReason } : {}),
      changes,
    });

    this.logger.log(
      `AUDIT ${JSON.stringify({
        audit: {
          action: 'ACADEMIC_YEAR_STATUS_CHANGED',
          actor: context.userId,
          tenantId: context.tenantId,
          schoolId,
          yearId,
          from: year.status,
          to: updateDto.status,
          isCurrentAutoPromoted: autoPromoted,
          override: usedOverride,
          ...(usedOverride && trimmedReason ? { overrideReason: trimmedReason } : {}),
          at: new Date().toISOString(),
        },
      })}`,
    );

    if (ensuresLock) {
      await this.lockWorkspaceAfterActivation(schoolId, yearId, context);
    }

    return this.yearResponse(updatedYear, context);
  }

  /**
   * P0.16 — Set `WorkspaceSettings.isLocked=true` on first academic year
   * activation. Idempotent (no-op if already locked). Uses a conditional
   * write so concurrent activations don't race.
   */
  private async lockWorkspaceSettingsIfUnlocked(context: RequestContext, schoolId: string, yearId: string): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();
    try {
      // #1569 BA3: the first lock keeps when and by which school year it
      // happened; a later relock after a support unlock keeps the first.
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        EntityKeyBuilder.workspaceSettings(),
        'SET isLocked = :locked, lockReason = :reason, updatedAt = :now, updatedBy = :by, ' +
          'firstLockedAt = if_not_exists(firstLockedAt, :now), firstLockedBy = if_not_exists(firstLockedBy, :holder) ADD version :inc',
        {
          ':inc': 1,
          ':locked': true,
          ':reason': 'Academic year activated — regional settings frozen',
          ':now': now,
          ':by': context.userId,
          ':false': false,
          ':holder': { schoolId, yearId },
        },
        'isLocked = :false OR attribute_not_exists(isLocked)',
      );
      this.logger.log(`WorkspaceSettings locked for tenant ${context.tenantId}`);
    } catch (err: any) {
      if (err.name === 'ConditionalCheckFailedException') {
        this.logger.debug(`WorkspaceSettings already locked for tenant ${context.tenantId}`);
        return;
      }
      throw err;
    }
  }

  /**
   * #1569 BA3: the year is active, so the workspace must be locked. One retry,
   * then 503 WORKSPACE_LOCK_FAILED; repeating the same active status retries
   * the lock (the year write is a no-op then).
   */
  private async lockWorkspaceAfterActivation(schoolId: string, yearId: string, context: RequestContext): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.lockWorkspaceSettingsIfUnlocked(context, schoolId, yearId);
        return;
      } catch (err: any) {
        this.logger.error(`Workspace lock after activating year ${yearId} failed (attempt ${attempt}): ${err?.name ?? 'error'}`);
        if (attempt >= 2) {
          throw new ServiceUnavailableException({
            code: 'WORKSPACE_LOCK_FAILED',
            errorCode: 'WORKSPACE_LOCK_FAILED',
            message: 'The year is active but the workspace settings could not be locked. Set the status to active again to retry.',
          });
        }
      }
    }
  }

  /**
   * #1569 BA19: opening the first school year while the workspace is still
   * unlocked freezes regional settings for every school, so only an
   * organization admin may do it, after confirming the workspace. Behind
   * `acadFirstYearAdminOnly` (off → warn → enforce).
   */
  private async assertFirstYearOpenAllowed(
    client: DynamoDBDocumentClient,
    schoolId: string,
    yearId: string,
    context: RequestContext,
  ): Promise<void> {
    const mode = await academicFlag('acadFirstYearAdminOnly', context.tenantId);
    if (mode === 'off') return;
    const settings = await this.dynamoDBClient.getItem<WorkspaceSettings>(client, context.tenantId, EntityKeyBuilder.workspaceSettings());
    if (settings?.isLocked) return;
    const code = context.globalRole !== 'TenantAdmin'
      ? 'FIRST_YEAR_ADMIN_ONLY'
      : !settings?.workspaceConfirmedAt ? 'WORKSPACE_NOT_CONFIRMED' : undefined;
    if (!code) return;
    if (!flaggedRefusal(mode, 'FirstYearOpenRefused', { Service: 'identity', Code: code })) return;
    if (code === 'FIRST_YEAR_ADMIN_ONLY') {
      throw new ForbiddenException({
        code,
        errorCode: code,
        message: 'Opening the first school year locks regional settings for every school; only an organization admin can do it.',
        details: { schoolId, yearId },
      });
    }
    throw new ConflictException({
      code,
      errorCode: code,
      message: 'Confirm the workspace settings before opening the first school year: it locks them.',
      details: { schoolId, yearId },
    });
  }

  /**
   * Set academic year as current
   */
  async setCurrentAcademicYear(
    schoolId: string,
    yearId: string,
    context: RequestContext
  ): Promise<AcademicYearResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const year = await this.dynamoDBClient.getItem<AcademicYear>(
      client,
      context.tenantId,
      EntityKeyBuilder.academicYear(schoolId, yearId)
    );

    if (!year) {
      throw new NotFoundException('Academic year not found');
    }

    await this.claimCurrent(client, schoolId, year.entityKey, context, this.setCurrentItem(year.entityKey, context), false);
    const updatedYear: AcademicYear = { ...year, isCurrent: true, updatedBy: context.userId };

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'ACADEMIC_YEAR',
      targetEntityId: yearId,
      action: 'update',
      changes: [
        { field: 'isCurrent', oldValue: year.isCurrent, newValue: true },
      ],
    });

    this.logger.log(`Academic year ${yearId} set as current for school ${schoolId}`);

    return this.yearResponse(updatedYear, context);
  }

  /** Every academic-year row of the school (terms and holidays share the prefix), all pages. */
  private yearRows(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext, consistentRead = false): Promise<AcademicYear[]> {
    return queryEveryPage<AcademicYear>(
      this.dynamoDBClient, client, context.tenantId, `SCHOOL#${schoolId}#YEAR#`,
      'entityType = :entityType', { ':entityType': 'ACADEMIC_YEAR' }, 500, consistentRead,
    );
  }

  /**
   * ACAD-7.B09 (#1293) — the school's single current year, decided over every
   * year row and set in one transaction with the previous one cleared.
   */
  private claimCurrent(
    client: DynamoDBDocumentClient,
    schoolId: string,
    targetKey: string,
    context: RequestContext,
    setTarget: NonNullable<TransactWriteCommandInput['TransactItems']>[number],
    onlyIfNone: boolean,
  ): Promise<'claimed' | 'held'> {
    return claimSingleHolder(this.dynamoDBClient, client, context.tenantId, {
      lockKey: `SCHOOL#${schoolId}#HOLDER#CURRENT_YEAR`,
      targetKey,
      setTarget,
      onlyIfNone,
      flagged: async () => (await this.yearRows(client, schoolId, context, true)).filter((y) => y.isCurrent === true),
      holds: (row) => row.entityType === 'ACADEMIC_YEAR' && row.isCurrent === true,
      clear: {
        UpdateExpression: 'SET isCurrent = :false, #version = if_not_exists(#version, :zero) + :one',
        ExpressionAttributeValues: { ':false': false, ':zero': 0, ':one': 1 },
        ExpressionAttributeNames: { '#version': 'version' },
      },
    });
  }

  private setCurrentItem(entityKey: string, context: RequestContext): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
    return {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: 'SET isCurrent = :true, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :one',
        ExpressionAttributeValues: { ':true': true, ':now': new Date().toISOString(), ':by': context.userId, ':zero': 0, ':one': 1 },
        ExpressionAttributeNames: { '#version': 'version' },
        ConditionExpression: 'attribute_exists(entityKey)',
      },
    };
  }

  // ============================================
  // Academic Year Rollover (RO-01a)
  // ============================================

  /**
   * Roll over an academic year into the next year (`dryRun` supported, idempotent).
   *
   * Creates the next year in `planning` status (`isCurrent: false`), copies active
   * grading periods (with paired Ed-Fi AcademicSessions) mapping dates to the same
   * BS (or Gregorian) month/day clamped to target month length and preserving
   * month-end alignment (e.g. Poush 30 2083 -> Poush 29 2084), confirms the school
   * week (`schoolDays`), and carries forward or clones year-bounded bell schedules.
   */
  async rolloverAcademicYear(
    schoolId: string,
    sourceYearId: string,
    dto: RolloverAcademicYearDto,
    context: RequestContext,
  ): Promise<RolloverAcademicYearResponseDto> {
    const dryRun = dto.dryRun === true;
    const copyBellSchedules = dto.copyBellSchedules !== false;

    const sourceYear = await this.getAcademicYear(schoolId, sourceYearId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const calendarSystem = await this.resolveRolloverCalendarSystem(
      client,
      context.tenantId,
      sourceYear,
      dto.calendarSystem,
    );

    const mapDate = (dateStr: string, preserveMonthEnd: boolean) => {
      try {
        return calendarSystem === 'bikram_sambat'
          ? mapAdDateToNextBsYear(dateStr, { preserveMonthEnd })
          : mapAdDateToNextGregorianYear(dateStr, { preserveMonthEnd });
      } catch (err) {
        throw new BadRequestException({
          code: 'ROLLOVER_DATE_OUT_OF_RANGE',
          errorCode: 'ROLLOVER_DATE_OUT_OF_RANGE',
          message:
            `Cannot roll over date "${dateStr}" in ${calendarSystem} calendar: ` +
            `${(err as Error).message}`,
        });
      }
    };

    const mappedYearStart = mapDate(sourceYear.startDate, false);
    const mappedYearEnd = mapDate(sourceYear.endDate, true);

    const derivedName = dto.name ?? this.deriveNextYearName(
      sourceYear.name,
      calendarSystem,
      mappedYearStart.targetAd,
      mappedYearEnd.targetAd,
      mappedYearStart.targetBs,
    );
    const derivedShortName = dto.shortName ?? this.deriveNextShortName(sourceYear.shortName);

    // 1. Check idempotency across existing years for this school using deterministic ID / lineage.
    const deterministicYearId = rolloverTargetYearId(schoolId, sourceYearId);
    const allYears = await this.yearRows(client, schoolId, context, true);
    const existingTargetYear = allYears.find(
      (y) =>
        y.yearId !== sourceYearId &&
        (y.yearId === deterministicYearId || y.rolledOverFromYearId === sourceYearId),
    );

    if (!existingTargetYear) {
      // Reject if an unrelated academic year overlaps the rolled-over window.
      for (const other of allYears) {
        if (other.yearId === sourceYearId) continue;
        if (mappedYearStart.targetAd <= other.endDate && other.startDate <= mappedYearEnd.targetAd) {
          throw new BadRequestException({
            message:
              `Rolled-over academic year [${mappedYearStart.targetAd} .. ${mappedYearEnd.targetAd}] ` +
              `overlaps with existing AY "${other.name}" [${other.startDate} .. ${other.endDate}].`,
            errorCode: 'AY_DATE_RANGE_OVERLAP',
            details: {
              conflictingYearId: other.yearId,
              conflictingYearName: other.name,
              conflictingStartDate: other.startDate,
              conflictingEndDate: other.endDate,
              requestedStartDate: mappedYearStart.targetAd,
              requestedEndDate: mappedYearEnd.targetAd,
            },
          });
        }
      }
    }

    let alreadyExists = !!existingTargetYear;
    const plannedTargetYearId = existingTargetYear?.yearId ?? deterministicYearId;
    const effectiveTargetStart = existingTargetYear?.startDate ?? mappedYearStart.targetAd;
    const effectiveTargetEnd = existingTargetYear?.endDate ?? mappedYearEnd.targetAd;

    // 2. Plan active grading periods (terms) to copy.
    const sourceTermsResult = await this.listGradingPeriods(schoolId, sourceYearId, context, false);
    const sourceTerms = [...sourceTermsResult.items].sort((a, b) => a.sequence - b.sequence);
    const existingTargetTerms = existingTargetYear
      ? (await this.listGradingPeriods(schoolId, existingTargetYear.yearId, context, false)).items
      : [];
    const existingTermBySequence = new Map(existingTargetTerms.map((t) => [t.sequence, t]));

    const termPlans: RolloverTermPlan[] = sourceTerms.map((term) => {
      const existingTerm = existingTermBySequence.get(term.sequence);
      const mappedStart = mapDate(term.startDate, false);
      const mappedEnd = mapDate(term.endDate, true);
      const mappedGradesDue = term.gradesDueDate ? mapDate(term.gradesDueDate, false).targetAd : undefined;
      const mappedReportCard = term.reportCardDate ? mapDate(term.reportCardDate, false).targetAd : undefined;

      // Clamp mapped term bounds within target year window defensively.
      const clampedStart = mappedStart.targetAd < effectiveTargetStart
        ? effectiveTargetStart
        : mappedStart.targetAd;
      const clampedEnd = mappedEnd.targetAd > effectiveTargetEnd
        ? effectiveTargetEnd
        : mappedEnd.targetAd;

      if (existingTerm) {
        return {
          action: 'already_exists',
          sourceTermId: term.termId,
          termId: existingTerm.termId,
          name: existingTerm.name,
          shortName: existingTerm.shortName,
          termType: existingTerm.termType,
          sequence: existingTerm.sequence,
          sourceStartDate: term.startDate,
          sourceEndDate: term.endDate,
          startDate: existingTerm.startDate,
          endDate: existingTerm.endDate,
          startDateBS: mappedStart.targetBs,
          endDateBS: mappedEnd.targetBs,
          gradesDueDate: existingTerm.gradesDueDate,
          reportCardDate: existingTerm.reportCardDate,
          clamped: mappedStart.clamped || mappedEnd.clamped,
          monthEndPreserved: mappedEnd.monthEndPreserved,
        };
      }

      return {
        action: 'create',
        sourceTermId: term.termId,
        name: term.name,
        shortName: term.shortName,
        termType: term.termType,
        sequence: term.sequence,
        sourceStartDate: term.startDate,
        sourceEndDate: term.endDate,
        startDate: clampedStart,
        endDate: clampedEnd,
        startDateBS: mappedStart.targetBs,
        endDateBS: mappedEnd.targetBs,
        gradesDueDate: mappedGradesDue,
        reportCardDate: mappedReportCard,
        clamped: mappedStart.clamped || mappedEnd.clamped || clampedStart !== mappedStart.targetAd || clampedEnd !== mappedEnd.targetAd,
        monthEndPreserved: mappedEnd.monthEndPreserved,
      };
    });

    // 3. Confirm school week (schoolDays lives on school config and carries over).
    const schoolDays = await resolveSchoolDayNames(
      this.dynamoDBClient,
      client,
      context.tenantId,
      schoolId,
    );

    // 4. Inspect active bell schedules (school-scoped).
    const bellRows = await queryEveryPage<BellSchedule>(
      this.dynamoDBClient,
      client,
      context.tenantId,
      BellScheduleKeyBuilder.bellSchedulesPrefix(schoolId),
      'entityType = :entityType',
      { ':entityType': 'BELLSCHEDULE' },
      200,
    );
    const activeBellSchedules = bellRows.filter((b) => b.isActive !== false);
    const bellSchedulePlans: RolloverBellSchedulePlan[] = [];
    const bellSchedulesToClone: Array<{ source: BellSchedule; effectiveDate: string; endDate: string; planIndex: number }> = [];

    for (const bs of activeBellSchedules) {
      // Open-ended bell schedules (or schedules already valid through target year) carry forward.
      if (!bs.endDate || bs.endDate >= effectiveTargetEnd) {
        bellSchedulePlans.push({
          action: 'carry_forward',
          sourceBellScheduleId: bs.bellScheduleId,
          bellScheduleId: bs.bellScheduleId,
          bellScheduleName: bs.bellScheduleName,
          dayType: bs.dayType,
          effectiveDate: bs.effectiveDate,
          endDate: bs.endDate,
          isDefault: bs.isDefault,
        });
        continue;
      }

      // Year-bounded bell schedules whose endDate fell within the source year get cloned if enabled.
      if (bs.endDate <= sourceYear.endDate && bs.endDate >= sourceYear.startDate) {
        const mappedEff = mapDate(bs.effectiveDate, false).targetAd;
        const mappedEnd = mapDate(bs.endDate, true).targetAd;
        const expectedCloneId = rolloverBellScheduleId(plannedTargetYearId, bs.bellScheduleId);
        const existingClone = activeBellSchedules.find(
          (other) =>
            other.bellScheduleId !== bs.bellScheduleId &&
            (other.bellScheduleId === expectedCloneId ||
              (other.bellScheduleName === bs.bellScheduleName &&
                other.effectiveDate === mappedEff)),
        );
        if (existingClone) {
          bellSchedulePlans.push({
            action: 'already_exists',
            sourceBellScheduleId: bs.bellScheduleId,
            bellScheduleId: existingClone.bellScheduleId,
            bellScheduleName: existingClone.bellScheduleName,
            dayType: existingClone.dayType,
            effectiveDate: existingClone.effectiveDate,
            endDate: existingClone.endDate,
            isDefault: existingClone.isDefault,
          });
        } else if (copyBellSchedules) {
          const planIndex = bellSchedulePlans.length;
          bellSchedulePlans.push({
            action: 'create',
            sourceBellScheduleId: bs.bellScheduleId,
            bellScheduleName: bs.bellScheduleName,
            dayType: bs.dayType,
            effectiveDate: mappedEff,
            endDate: mappedEnd,
            isDefault: false,
          });
          bellSchedulesToClone.push({
            source: bs,
            effectiveDate: mappedEff,
            endDate: mappedEnd,
            planIndex,
          });
        }
      }
    }

    const targetYearPlan = {
      action: (existingTargetYear ? 'already_exists' : 'create') as 'create' | 'already_exists',
      ...(existingTargetYear ? { yearId: existingTargetYear.yearId } : {}),
      name: existingTargetYear?.name ?? derivedName,
      ...(existingTargetYear?.shortName ?? derivedShortName
        ? { shortName: existingTargetYear?.shortName ?? derivedShortName }
        : {}),
      startDate: effectiveTargetStart,
      endDate: effectiveTargetEnd,
      ...(mappedYearStart.targetBs ? { startDateBS: existingTargetYear?.startDateBS ?? mappedYearStart.targetBs } : {}),
      ...(mappedYearEnd.targetBs ? { endDateBS: existingTargetYear?.endDateBS ?? mappedYearEnd.targetBs } : {}),
      status: existingTargetYear?.status ?? ('planning' as const),
      isCurrent: existingTargetYear?.isCurrent ?? false,
      calendarType: existingTargetYear?.calendarType ?? sourceYear.calendarType,
      rolledOverFromYearId: sourceYearId,
      clamped: mappedYearStart.clamped || mappedYearEnd.clamped,
      monthEndPreserved: mappedYearEnd.monthEndPreserved,
    };

    if (dryRun) {
      return {
        dryRun: true,
        alreadyExists,
        calendarSystem,
        sourceYearId,
        targetYear: targetYearPlan,
        terms: termPlans,
        schoolWeek: {
          schoolDays,
          action: 'preserved',
        },
        bellSchedules: bellSchedulePlans,
        summary: {
          yearCreated: !existingTargetYear,
          termsCreated: termPlans.filter((t) => t.action === 'create').length,
          termsExisting: termPlans.filter((t) => t.action === 'already_exists').length,
          bellSchedulesCreated: bellSchedulePlans.filter((b) => b.action === 'create').length,
          bellSchedulesCarriedForward: bellSchedulePlans.filter((b) => b.action === 'carry_forward').length,
        },
      };
    }

    // 5. Apply writes (concurrently idempotent via deterministic UUIDv5 IDs + conditional puts).
    const now = new Date().toISOString();
    let targetYearId = plannedTargetYearId;
    let yearCreated = false;

    if (!existingTargetYear) {
      const targetYearEntity = createAcademicYearEntity(
        context.tenantId,
        schoolId,
        targetYearId,
        {
          name: targetYearPlan.name,
          shortName: targetYearPlan.shortName,
          startDate: targetYearPlan.startDate,
          endDate: targetYearPlan.endDate,
          startDateBS: targetYearPlan.startDateBS,
          endDateBS: targetYearPlan.endDateBS,
          status: 'planning',
          isCurrent: false,
          calendarType: targetYearPlan.calendarType,
          rolledOverFromYearId: sourceYearId,
          createdAt: now,
          createdBy: context.userId,
          updatedAt: now,
          updatedBy: context.userId,
          version: 1,
        },
      );

      try {
        await this.dynamoDBClient.putItem(client, targetYearEntity, 'attribute_not_exists(entityKey)');
        yearCreated = true;
        targetYearPlan.yearId = targetYearId;

        await this.auditedWrite.emit(context, {
          schoolId,
          targetEntity: 'ACADEMIC_YEAR',
          targetEntityId: targetYearId,
          action: 'create',
          changes: [
            { field: 'name', oldValue: null, newValue: targetYearEntity.name },
            { field: 'startDate', oldValue: null, newValue: targetYearEntity.startDate },
            { field: 'endDate', oldValue: null, newValue: targetYearEntity.endDate },
            { field: 'status', oldValue: null, newValue: 'planning' },
            { field: 'isCurrent', oldValue: null, newValue: false },
            { field: 'rolledOverFromYearId', oldValue: null, newValue: sourceYearId },
          ],
        });
      } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') {
          throw err;
        }
        // R1: concurrent rollover won the write; re-read and converge cleanly to already_exists.
        const winner = await this.dynamoDBClient.getItem<AcademicYear>(
          client,
          context.tenantId,
          EntityKeyBuilder.academicYear(schoolId, targetYearId),
          true,
        );
        yearCreated = false;
        alreadyExists = true;
        targetYearPlan.action = 'already_exists';
        targetYearPlan.yearId = winner?.yearId ?? targetYearId;
        if (winner) {
          targetYearId = winner.yearId;
          targetYearPlan.name = winner.name;
          if (winner.shortName !== undefined) targetYearPlan.shortName = winner.shortName;
          targetYearPlan.startDate = winner.startDate;
          targetYearPlan.endDate = winner.endDate;
          targetYearPlan.status = winner.status;
          targetYearPlan.isCurrent = winner.isCurrent;
        }
      }
    }

    let termsCreated = 0;
    for (const plan of termPlans) {
      if (plan.action !== 'create') continue;
      const deterministicTId = rolloverTermId(targetYearId, plan.sequence);
      const deterministicSId = rolloverSessionId(targetYearId, plan.sequence);
      try {
        const createdTerm = await this.createGradingPeriod(
          schoolId,
          targetYearId,
          {
            name: plan.name,
            shortName: plan.shortName,
            termType: plan.termType,
            sequence: plan.sequence,
            startDate: plan.startDate,
            endDate: plan.endDate,
            gradesDueDate: plan.gradesDueDate,
            reportCardDate: plan.reportCardDate,
          },
          context,
          {
            termId: deterministicTId,
            academicSessionId: deterministicSId,
            conditionalPut: true,
          },
        );
        plan.termId = createdTerm.termId;
        termsCreated++;
      } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') {
          throw err;
        }
        // R1: concurrent rollover already wrote this deterministic term; re-read into already_exists.
        const existingTerm = await this.dynamoDBClient.getItem<GradingPeriod>(
          client,
          context.tenantId,
          EntityKeyBuilder.term(schoolId, targetYearId, deterministicTId),
          true,
        );
        plan.action = 'already_exists';
        plan.termId = existingTerm?.termId ?? deterministicTId;
        if (existingTerm) {
          plan.name = existingTerm.name;
          plan.startDate = existingTerm.startDate;
          plan.endDate = existingTerm.endDate;
        }
      }
    }

    let bellSchedulesCreated = 0;
    for (const item of bellSchedulesToClone) {
      const newBellId = rolloverBellScheduleId(targetYearId, item.source.bellScheduleId);
      const clonedBell = createBellScheduleEntity(
        context.tenantId,
        schoolId,
        newBellId,
        {
          bellScheduleName: item.source.bellScheduleName,
          alternateDayName: item.source.alternateDayName,
          dayType: item.source.dayType,
          classPeriods: item.source.classPeriods,
          totalInstructionalTime: item.source.totalInstructionalTime,
          startTime: item.source.startTime,
          endTime: item.source.endTime,
          effectiveDate: item.effectiveDate,
          endDate: item.endDate,
          isDefault: false,
          isActive: true,
          description: item.source.description,
          createdAt: now,
          createdBy: context.userId,
          updatedAt: now,
          updatedBy: context.userId,
          version: 1,
        },
      );
      try {
        await this.dynamoDBClient.putItem(client, clonedBell, 'attribute_not_exists(entityKey)');
        bellSchedulePlans[item.planIndex].bellScheduleId = newBellId;
        bellSchedulesCreated++;

        await this.auditedWrite.emit(context, {
          schoolId,
          targetEntity: 'BELL_SCHEDULE',
          targetEntityId: newBellId,
          action: 'create',
          changes: [
            { field: 'bellScheduleName', oldValue: null, newValue: clonedBell.bellScheduleName },
            { field: 'effectiveDate', oldValue: null, newValue: clonedBell.effectiveDate },
            { field: 'endDate', oldValue: null, newValue: clonedBell.endDate ?? null },
            { field: 'rolledOverFromBellScheduleId', oldValue: null, newValue: item.source.bellScheduleId },
          ],
        });
      } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') {
          throw err;
        }
        // R1: concurrent rollover already wrote this deterministic bell clone; re-read into already_exists.
        const existingBell = await this.dynamoDBClient.getItem<BellSchedule>(
          client,
          context.tenantId,
          BellScheduleKeyBuilder.bellSchedule(schoolId, newBellId),
          true,
        );
        bellSchedulePlans[item.planIndex].action = 'already_exists';
        bellSchedulePlans[item.planIndex].bellScheduleId = existingBell?.bellScheduleId ?? newBellId;
      }
    }

    this.logger.log(
      `Academic year rollover (${sourceYearId} -> ${targetYearId}) for school ${schoolId}: ` +
      `yearCreated=${yearCreated}, termsCreated=${termsCreated}, bellSchedulesCreated=${bellSchedulesCreated}`,
    );

    return {
      dryRun: false,
      alreadyExists,
      calendarSystem,
      sourceYearId,
      targetYear: targetYearPlan,
      terms: termPlans,
      schoolWeek: {
        schoolDays,
        action: 'preserved',
      },
      bellSchedules: bellSchedulePlans,
      summary: {
        yearCreated,
        termsCreated,
        termsExisting: termPlans.filter((t) => t.action === 'already_exists').length,
        bellSchedulesCreated,
        bellSchedulesCarriedForward: bellSchedulePlans.filter((b) => b.action === 'carry_forward').length,
      },
    };
  }

  private async resolveRolloverCalendarSystem(
    client: DynamoDBDocumentClient,
    tenantId: string,
    sourceYear: AcademicYearResponseDto,
    explicit?: 'bikram_sambat' | 'gregorian',
  ): Promise<'bikram_sambat' | 'gregorian'> {
    if (explicit) return explicit;

    try {
      const settings = await this.dynamoDBClient.getItem<{ calendarSystem?: string }>(
        client,
        tenantId,
        EntityKeyBuilder.workspaceSettings(),
      );
      if (settings?.calendarSystem === 'bikram_sambat' || settings?.calendarSystem === 'gregorian') {
        return settings.calendarSystem;
      }
    } catch {
      // Fall through to archetype / BS-hint check.
    }

    try {
      const tenant = await this.dynamoDBClient.getItem<{ archetype?: string }>(
        client,
        tenantId,
        EntityKeyBuilder.tenantMetadata(),
      );
      if (tenant?.archetype?.toUpperCase() === 'PABSON') {
        return 'bikram_sambat';
      }
    } catch {
      // Fall through to BS-hint check.
    }

    if (sourceYear.startDateBS || sourceYear.endDateBS) {
      return 'bikram_sambat';
    }
    return 'gregorian';
  }

  private deriveNextYearName(
    sourceName: string,
    calendarSystem: 'bikram_sambat' | 'gregorian',
    targetStartAd: string,
    targetEndAd: string,
    targetStartBs?: string,
  ): string {
    const rangeMatch = /(\d{4})\s*([-–/])\s*(\d{4})/.exec(sourceName);
    if (rangeMatch) {
      const next = sourceName.replace(
        rangeMatch[0],
        `${Number(rangeMatch[1]) + 1}${rangeMatch[2]}${Number(rangeMatch[3]) + 1}`,
      );
      if (next.length >= 4 && next.length <= 20) return next;
    }

    const singleMatch = /\b(\d{4})\b/.exec(sourceName);
    if (singleMatch) {
      const next = sourceName.replace(singleMatch[1], String(Number(singleMatch[1]) + 1));
      if (next.length >= 4 && next.length <= 20) return next;
    }

    if (calendarSystem === 'bikram_sambat' && targetStartBs) {
      return `BS ${targetStartBs.slice(0, 4)}`;
    }
    return `${targetStartAd.slice(0, 4)}-${targetEndAd.slice(0, 4)}`;
  }

  private deriveNextShortName(sourceShortName?: string): string | undefined {
    if (!sourceShortName) return undefined;
    const range4 = /(\d{4})([-–/])(\d{4})/.exec(sourceShortName);
    if (range4) {
      const next = sourceShortName.replace(range4[0], `${Number(range4[1]) + 1}${range4[2]}${Number(range4[3]) + 1}`);
      return next.length <= 10 ? next : undefined;
    }
    const range2 = /(\d{2})([-–/])(\d{2})/.exec(sourceShortName);
    if (range2) {
      const next = sourceShortName.replace(
        range2[0],
        `${String((Number(range2[1]) + 1) % 100).padStart(2, '0')}${range2[2]}${String((Number(range2[3]) + 1) % 100).padStart(2, '0')}`,
      );
      return next.length <= 10 ? next : undefined;
    }
    const single4 = /(\d{4})/.exec(sourceShortName);
    if (single4) {
      const next = sourceShortName.replace(single4[1], String(Number(single4[1]) + 1));
      return next.length <= 10 ? next : undefined;
    }
    return undefined;
  }

  // ============================================
  // Grading Period Operations
  // ============================================

  /**
   * Create a grading period
   */
  async createGradingPeriod(
    schoolId: string,
    yearId: string,
    createDto: CreateGradingPeriodDto,
    context: RequestContext,
    options?: {
      termId?: string;
      academicSessionId?: string;
      conditionalPut?: boolean;
    },
  ): Promise<GradingPeriodWithWarnings> {
    const now = new Date().toISOString();
    const termId = options?.termId ?? uuid();

    // Validate year exists
    const year = await this.getAcademicYear(schoolId, yearId, context);
    if (!year) {
      throw new NotFoundException('Academic year not found');
    }

    // Validate dates
    if (new Date(createDto.endDate) <= new Date(createDto.startDate)) {
      throw new BadRequestException('End date must be after start date');
    }

    // #1723 — a retried year setup finds its term: same sequence, name and dates.
    if (!options?.termId) {
      const same = (await this.listGradingPeriods(schoolId, yearId, context)).items.find((t) => t.sequence === createDto.sequence
        && t.startDate === createDto.startDate && t.endDate === createDto.endDate && sameName(t.name, createDto.name));
      if (same) return { ...same, alreadyExisted: true };
    }

    // CF-04: terms within an academic year cannot overlap.
    // On conditional deterministic rollover retry, exclude our own termId so the
    // conditional put surfaces ConditionalCheckFailedException for clean dedupe.
    await this.validateNoTermOverlap(
      schoolId,
      yearId,
      createDto.startDate,
      createDto.endDate,
      options?.conditionalPut ? termId : undefined,
      context,
    );

    // Sprint S1.2 — validate exam window is inside the term range.
    // Throws BadRequestException with stable errorCode `EXAM_DATES_OUT_OF_TERM_RANGE`.
    this.validateExamDateRange(
      createDto.startDate,
      createDto.endDate,
      createDto.examStartDate,
      createDto.examEndDate,
    );

    // Validate against linked academic session if provided
    if (createDto.academicSessionId && this.academicSessionService) {
      const session = await this.academicSessionService.getSession(
        schoolId,
        createDto.academicSessionId,
        context
      );
      if (createDto.startDate < session.beginDate || createDto.endDate > session.endDate) {
        throw new BadRequestException(
          `Grading period dates must fall within linked session "${session.sessionName}" (${session.beginDate} to ${session.endDate})`
        );
      }
    }

    const period = createGradingPeriodEntity(
      context.tenantId,
      schoolId,
      yearId,
      termId,
      {
        name: createDto.name,
        shortName: createDto.shortName,
        termType: createDto.termType,
        sequence: createDto.sequence,
        startDate: createDto.startDate,
        endDate: createDto.endDate,
        gradesDueDate: createDto.gradesDueDate,
        reportCardDate: createDto.reportCardDate,
        examStartDate: createDto.examStartDate,
        examEndDate: createDto.examEndDate,
        isActive: true,
        academicSessionId: createDto.academicSessionId,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.dynamoDBClient.putItem(
      client,
      period,
      options?.conditionalPut ? 'attribute_not_exists(entityKey)' : undefined,
    );

    this.logger.log(`Grading period created: ${period.name} (${termId}) for year ${yearId}`);

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'GRADING_PERIOD',
      targetEntityId: termId,
      action: 'create',
      changes: [
        { field: 'name', oldValue: null, newValue: createDto.name },
        { field: 'startDate', oldValue: null, newValue: createDto.startDate },
        { field: 'endDate', oldValue: null, newValue: createDto.endDate },
        ...(createDto.examStartDate !== undefined
          ? [{ field: 'examStartDate', oldValue: null, newValue: createDto.examStartDate }]
          : []),
        ...(createDto.examEndDate !== undefined
          ? [{ field: 'examEndDate', oldValue: null, newValue: createDto.examEndDate }]
          : []),
      ],
    });

    let createWarnings: HolidayOverlapWarning[] = [];
    if (createDto.examStartDate !== undefined && createDto.examEndDate !== undefined) {
      await this.syncExamWindowEvents(
        schoolId,
        yearId,
        termId,
        createDto.name,
        undefined,
        undefined,
        createDto.examStartDate,
        createDto.examEndDate,
        context,
      );
      createWarnings = await this.findHolidayOverlaps(
        schoolId,
        yearId,
        createDto.examStartDate,
        createDto.examEndDate,
        context,
      );
    }

    if (!createDto.academicSessionId && this.academicSessionService) {
      try {
        const termDescriptor = this.mapTermTypeToDescriptor(createDto.termType, createDto.sequence);
        const session = await this.academicSessionService.createSession(
          schoolId,
          {
            academicYearId: yearId,
            sessionName: createDto.name,
            beginDate: createDto.startDate,
            endDate: createDto.endDate,
            termDescriptor,
            gradingPeriodIds: [termId],
          },
          context,
          {
            ...(options?.academicSessionId ? { sessionId: options.academicSessionId } : {}),
            ...(options?.conditionalPut ? { conditionalPut: true } : {}),
            skipAutoPairGradingPeriod: true,
          },
        );

        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          EntityKeyBuilder.term(schoolId, yearId, termId),
          'SET academicSessionId = :sid',
          { ':sid': session.academicSessionId },
        );
        period.academicSessionId = session.academicSessionId;

        this.logger.log(
          `Auto-created AcademicSession "${session.sessionName}" (${session.academicSessionId}) for grading period ${termId}`
        );
      } catch (err) {
        this.logger.warn(
          `Failed to auto-create AcademicSession for grading period ${termId}: ${(err as Error).message}`
        );
      }
    }

    const baseResponse = this.toGradingPeriodResponse(period);
    return createWarnings.length > 0
      ? { ...baseResponse, warnings: createWarnings }
      : baseResponse;
  }

  /**
   * List grading periods for an academic year
   */
  async listGradingPeriods(
    schoolId: string,
    yearId: string,
    context: RequestContext,
    includeInactive = false,
  ): Promise<PaginatedResult<GradingPeriodResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.query<GradingPeriod>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#YEAR#${yearId}#TERM#`,
      'entityType = :entityType',
      { ':entityType': 'TERM' },
      undefined,
      50
    );

    // #1547: a removed period is stored with isActive false and stays hidden unless asked for.
    // A deleted one is never listed.
    const sorted = result.items
      .filter(p => !p.deletedAt && (includeInactive || p.isActive !== false))
      .sort((a, b) => a.sequence - b.sequence);

    return {
      items: sorted.map(p => this.toGradingPeriodResponse(p)),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Update grading period
   */
  async updateGradingPeriod(
    schoolId: string,
    yearId: string,
    termId: string,
    updateDto: UpdateGradingPeriodDto,
    context: RequestContext
  ): Promise<GradingPeriodWithWarnings> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const period = await this.dynamoDBClient.getItem<GradingPeriod>(
      client,
      context.tenantId,
      EntityKeyBuilder.term(schoolId, yearId, termId)
    );

    if (!period || period.deletedAt) {
      throw new NotFoundException('Grading period not found');
    }

    const effectiveStart = updateDto.startDate ?? period.startDate;
    const effectiveEnd = updateDto.endDate ?? period.endDate;

    if (updateDto.startDate || updateDto.endDate) {
      if (new Date(effectiveEnd) <= new Date(effectiveStart)) {
        throw new BadRequestException('End date must be after start date');
      }
      await this.validateNoTermOverlap(
        schoolId,
        yearId,
        effectiveStart,
        effectiveEnd,
        termId,
        context,
      );
    } else if (updateDto.isActive === true && period.isActive === false) {
      await this.validateNoTermOverlap(
        schoolId,
        yearId,
        effectiveStart,
        effectiveEnd,
        termId,
        context,
      );
    }

    const updates: string[] = [];
    const removes: string[] = [];
    const values: Record<string, any> = {};
    const generalChanges: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
    const nameChanged = !!(updateDto.name && updateDto.name !== period.name);

    if (updateDto.name) {
      updates.push('#name = :name');
      values[':name'] = updateDto.name;
      if (nameChanged) {
        generalChanges.push({ field: 'name', oldValue: period.name, newValue: updateDto.name });
      }
    }
    if (updateDto.shortName !== undefined) {
      updates.push('shortName = :shortName');
      values[':shortName'] = updateDto.shortName;
      if (updateDto.shortName !== period.shortName) {
        generalChanges.push({ field: 'shortName', oldValue: period.shortName ?? null, newValue: updateDto.shortName });
      }
    }
    if (updateDto.startDate) {
      updates.push('startDate = :startDate');
      values[':startDate'] = updateDto.startDate;
      if (updateDto.startDate !== period.startDate) {
        generalChanges.push({ field: 'startDate', oldValue: period.startDate, newValue: updateDto.startDate });
      }
    }
    if (updateDto.endDate) {
      updates.push('endDate = :endDate');
      values[':endDate'] = updateDto.endDate;
      if (updateDto.endDate !== period.endDate) {
        generalChanges.push({ field: 'endDate', oldValue: period.endDate, newValue: updateDto.endDate });
      }
    }
    if (updateDto.gradesDueDate !== undefined) {
      updates.push('gradesDueDate = :gradesDueDate');
      values[':gradesDueDate'] = updateDto.gradesDueDate;
      if (updateDto.gradesDueDate !== period.gradesDueDate) {
        generalChanges.push({ field: 'gradesDueDate', oldValue: period.gradesDueDate ?? null, newValue: updateDto.gradesDueDate });
      }
    }
    if (updateDto.reportCardDate !== undefined) {
      updates.push('reportCardDate = :reportCardDate');
      values[':reportCardDate'] = updateDto.reportCardDate;
      if (updateDto.reportCardDate !== period.reportCardDate) {
        generalChanges.push({ field: 'reportCardDate', oldValue: period.reportCardDate ?? null, newValue: updateDto.reportCardDate });
      }
    }
    if (updateDto.isActive !== undefined) {
      updates.push('isActive = :isActive');
      values[':isActive'] = updateDto.isActive;
      if (updateDto.isActive !== period.isActive) {
        generalChanges.push({ field: 'isActive', oldValue: period.isActive, newValue: updateDto.isActive });
      }
    }
    if ((updateDto as any).academicSessionId !== undefined) {
      const sessionId = (updateDto as any).academicSessionId;
      if (sessionId && this.academicSessionService) {
        const session = await this.academicSessionService.getSession(schoolId, sessionId, context);
        if (effectiveStart < session.beginDate || effectiveEnd > session.endDate) {
          throw new BadRequestException(
            `Grading period dates must fall within linked session "${session.sessionName}" (${session.beginDate} to ${session.endDate})`
          );
        }
      }
      updates.push('academicSessionId = :academicSessionId');
      values[':academicSessionId'] = sessionId;
      if (sessionId !== period.academicSessionId) {
        generalChanges.push({ field: 'academicSessionId', oldValue: period.academicSessionId ?? null, newValue: sessionId });
      }
    }

    // CF-03 — exam window write + clear path.
    // Sending explicit `null` (or `''`) clears the exam date via DDB REMOVE
    // and strips synced exam_window events from CalendarDate rows.
    // Reject half-clears: both examStartDate and examEndDate must be cleared together.
    const isClearStart = updateDto.examStartDate === null || (updateDto.examStartDate as unknown) === '';
    const isClearEnd = updateDto.examEndDate === null || (updateDto.examEndDate as unknown) === '';
    if (isClearStart !== isClearEnd) {
      throw new BadRequestException({
        code: 'INVALID_EXAM_DATE_RANGE',
        errorCode: 'INVALID_EXAM_DATE_RANGE',
        message: 'To clear an exam window, set both examStartDate and examEndDate to null.',
      });
    }
    const effectiveExamStart = isClearStart
      ? undefined
      : (updateDto.examStartDate !== undefined ? updateDto.examStartDate : period.examStartDate);
    const effectiveExamEnd = isClearEnd
      ? undefined
      : (updateDto.examEndDate !== undefined ? updateDto.examEndDate : period.examEndDate);

    if (
      updateDto.examStartDate !== undefined ||
      updateDto.examEndDate !== undefined ||
      updateDto.startDate !== undefined ||
      updateDto.endDate !== undefined
    ) {
      this.validateExamDateRange(
        effectiveStart,
        effectiveEnd,
        effectiveExamStart,
        effectiveExamEnd,
      );
    }

    const examChanges: { field: string; oldValue: any; newValue: any }[] = [];

    if (isClearStart) {
      if (period.examStartDate !== undefined) {
        removes.push('examStartDate');
        examChanges.push({
          field: 'examStartDate',
          oldValue: period.examStartDate,
          newValue: null,
        });
      }
    } else if (updateDto.examStartDate !== undefined && updateDto.examStartDate !== period.examStartDate) {
      updates.push('examStartDate = :examStartDate');
      values[':examStartDate'] = updateDto.examStartDate;
      examChanges.push({
        field: 'examStartDate',
        oldValue: period.examStartDate ?? null,
        newValue: updateDto.examStartDate,
      });
    }

    if (isClearEnd) {
      if (period.examEndDate !== undefined) {
        removes.push('examEndDate');
        examChanges.push({
          field: 'examEndDate',
          oldValue: period.examEndDate,
          newValue: null,
        });
      }
    } else if (updateDto.examEndDate !== undefined && updateDto.examEndDate !== period.examEndDate) {
      updates.push('examEndDate = :examEndDate');
      values[':examEndDate'] = updateDto.examEndDate;
      examChanges.push({
        field: 'examEndDate',
        oldValue: period.examEndDate ?? null,
        newValue: updateDto.examEndDate,
      });
    }

    if (updates.length === 0 && removes.length === 0) {
      return this.toGradingPeriodResponse(period);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;

    const updateExpr = removes.length > 0
      ? `SET ${updates.join(', ')} REMOVE ${removes.join(', ')}`
      : `SET ${updates.join(', ')}`;

    const updatedPeriod = await this.dynamoDBClient.updateItem<GradingPeriod>(
      client,
      context.tenantId,
      EntityKeyBuilder.term(schoolId, yearId, termId),
      updateExpr,
      values,
      undefined,
      updateDto.name ? { '#name': 'name' } : undefined
    );

    // Ensure cleared fields are absent on the returned object even if a unit test
    // stubs updateItem without simulating DDB REMOVE.
    if (isClearStart) delete updatedPeriod.examStartDate;
    if (isClearEnd) delete updatedPeriod.examEndDate;

    this.logger.log(`Grading period updated: ${termId}`);

    if (generalChanges.length > 0) {
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'GRADING_PERIOD',
        targetEntityId: termId,
        action: 'update',
        changes: generalChanges,
      });
    }

    if (examChanges.length > 0) {
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'GRADING_PERIOD',
        targetEntityId: termId,
        action: 'exam_dates_updated',
        changes: examChanges,
      });
    }

    // CF-03 — sync exam window on exam-date change OR term rename while an exam window exists.
    const shouldSyncExamWindow =
      examChanges.length > 0 ||
      (nameChanged && !!(updatedPeriod.examStartDate && updatedPeriod.examEndDate));

    if (shouldSyncExamWindow) {
      await this.syncExamWindowEvents(
        schoolId,
        yearId,
        termId,
        updatedPeriod.name,
        period.examStartDate,
        period.examEndDate,
        updatedPeriod.examStartDate,
        updatedPeriod.examEndDate,
        context,
        { termRenamed: nameChanged },
      );
    }

    let updateWarnings: HolidayOverlapWarning[] = [];
    if (updatedPeriod.examStartDate && updatedPeriod.examEndDate) {
      updateWarnings = await this.findHolidayOverlaps(
        schoolId,
        yearId,
        updatedPeriod.examStartDate,
        updatedPeriod.examEndDate,
        context,
      );
    }

    const baseResponse = this.toGradingPeriodResponse(updatedPeriod);
    return updateWarnings.length > 0
      ? { ...baseResponse, warnings: updateWarnings }
      : baseResponse;
  }

  /**
   * Delete a grading period. Refused while an exam or a gradebook row in
   * academics refers to it, and in a completed or archived year. The row is
   * kept with isActive false and deletedAt, its exam-window calendar events are
   * cleared, and its academic session is left as is (course offerings use it).
   */
  async deleteGradingPeriod(
    schoolId: string,
    yearId: string,
    termId: string,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const key = EntityKeyBuilder.term(schoolId, yearId, termId);
    const period = await this.dynamoDBClient.getItem<GradingPeriod>(client, context.tenantId, key);
    if (!period || period.deletedAt) {
      throw new NotFoundException('Grading period not found');
    }

    const year = await this.getAcademicYear(schoolId, yearId, context);
    if (year && (year.status === 'completed' || year.status === 'archived')) {
      throw new ConflictException({
        code: 'ACADEMIC_YEAR_CLOSED',
        errorCode: 'ACADEMIC_YEAR_CLOSED',
        message: `A grading period of a ${year.status} academic year cannot be deleted.`,
      });
    }

    if (!this.termUsageReader) {
      throw new Error('AcademicsTermUsageReaderService is not provided');
    }
    const usage = await this.termUsageReader.termUsage(context.tenantId, schoolId, termId);
    if (usage.exams || usage.grades || !usage.verified) {
      throw new ConflictException({
        code: 'GRADING_PERIOD_IN_USE',
        errorCode: 'GRADING_PERIOD_IN_USE',
        message: usage.verified
          ? 'This grading period has exams or marks. Retire it instead (isActive false).'
          : 'Could not confirm that this grading period has no marks. Retire it instead (isActive false).',
        meta: { exams: usage.exams, grades: usage.grades, verified: usage.verified },
      });
    }

    const now = new Date().toISOString();
    try {
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        key,
        'SET isActive = :false, deletedAt = :now, deletedBy = :by, updatedAt = :now, updatedBy = :by',
        { ':false': false, ':now': now, ':by': context.userId },
        'attribute_exists(entityKey) AND attribute_not_exists(deletedAt)',
      );
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new NotFoundException('Grading period not found');
      }
      throw err;
    }

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'GRADING_PERIOD',
      targetEntityId: termId,
      action: 'delete',
      changes: [
        { field: 'yearId', oldValue: yearId, newValue: null },
        { field: 'name', oldValue: period.name, newValue: null },
        { field: 'startDate', oldValue: period.startDate, newValue: null },
        { field: 'endDate', oldValue: period.endDate, newValue: null },
      ],
    });

    if (period.examStartDate && period.examEndDate) {
      await this.syncExamWindowEvents(
        schoolId,
        yearId,
        termId,
        period.name,
        period.examStartDate,
        period.examEndDate,
        undefined,
        undefined,
        context,
      );
    }

    this.logger.log(`Grading period deleted: ${termId}`);
  }

  // ============================================
  // Holiday Operations
  // ============================================

  /**
   * Create a holiday (or reconcile an existing seed-imported holiday when
   * `createDto.source` matches an existing holiday from the same `seedId` and
   * normalized name — SEED-01).
   */
  async createHoliday(
    schoolId: string,
    yearId: string,
    createDto: CreateHolidayDto,
    context: RequestContext
  ): Promise<HolidayResponseDto> {
    // S2: validate client-supplied seed provenance against canonical HOLIDAY_SEEDS.
    const validatedSource = assertValidHolidaySeedProvenance(createDto.source);
    const now = new Date().toISOString();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const incomingAffectsStudents = createDto.affectsStudents !== false;
    const incomingAffectsStaff = createDto.affectsStaff !== false;

    // SEED-01: When re-importing from a holiday seed (e.g. provisional -> confirmed),
    // find any existing holiday in this year from the same seedId + name so we
    // reconcile unmodified rows safely without clobbering operator edits.
    let existingRows: Holiday[] = [];
    let matchedExisting: Holiday | undefined;
    if (validatedSource) {
      const normalizedName = createDto.name.trim().toLowerCase();
      existingRows = await queryEveryPage<Holiday>(
        this.dynamoDBClient,
        client,
        context.tenantId,
        `SCHOOL#${schoolId}#YEAR#${yearId}#HOLIDAY#`,
        'entityType = :entityType',
        { ':entityType': 'HOLIDAY' },
        200,
        true,
      );
      matchedExisting = existingRows.find(
        (h) =>
          h.source?.seedId === validatedSource.seedId &&
          h.name.trim().toLowerCase() === normalizedName,
      );
    }

    if (matchedExisting && validatedSource) {
      // S2: never clobber operator-edited holiday rows. Update provenance only
      // and return `reconciled: 'conflict'` plus `proposedChanges`.
      if (isHolidayOperatorEdited(matchedExisting)) {
        const proposedChanges: HolidayProposedChange[] = [];
        if (matchedExisting.date !== createDto.date) {
          proposedChanges.push({
            field: 'date',
            currentValue: matchedExisting.date,
            proposedValue: createDto.date,
          });
        }
        if ((matchedExisting.endDate ?? null) !== (createDto.endDate ?? null)) {
          proposedChanges.push({
            field: 'endDate',
            currentValue: matchedExisting.endDate ?? null,
            proposedValue: createDto.endDate ?? null,
          });
        }
        if (matchedExisting.holidayType !== createDto.holidayType) {
          proposedChanges.push({
            field: 'holidayType',
            currentValue: matchedExisting.holidayType,
            proposedValue: createDto.holidayType,
          });
        }
        if (matchedExisting.affectsStudents !== incomingAffectsStudents) {
          proposedChanges.push({
            field: 'affectsStudents',
            currentValue: matchedExisting.affectsStudents,
            proposedValue: incomingAffectsStudents,
          });
        }
        if (matchedExisting.affectsStaff !== incomingAffectsStaff) {
          proposedChanges.push({
            field: 'affectsStaff',
            currentValue: matchedExisting.affectsStaff,
            proposedValue: incomingAffectsStaff,
          });
        }
        if (matchedExisting.name !== createDto.name) {
          proposedChanges.push({
            field: 'name',
            currentValue: matchedExisting.name,
            proposedValue: createDto.name,
          });
        }

        const provenanceOnlyHoliday: Holiday = {
          ...matchedExisting,
          source: validatedSource,
          updatedAt: now,
          updatedBy: context.userId,
          version: (matchedExisting.version ?? 1) + 1,
        };

        await this.dynamoDBClient.putItem(client, provenanceOnlyHoliday);

        await this.auditedWrite.emit(context, {
          schoolId,
          targetEntity: 'HOLIDAY',
          targetEntityId: matchedExisting.holidayId,
          action: 'update',
          changes: [
            { field: 'yearId', oldValue: yearId, newValue: yearId },
            { field: 'source', oldValue: matchedExisting.source ?? null, newValue: validatedSource },
            { field: 'reconciled', oldValue: null, newValue: 'conflict' },
          ],
        });

        this.logger.log(
          `Holiday reconcile conflict (operator edits preserved): ${matchedExisting.name} ` +
          `(${matchedExisting.date}) for year ${yearId}; proposedChanges=${proposedChanges.length}`,
        );

        return {
          ...this.toHolidayResponse(provenanceOnlyHoliday),
          reconciled: 'conflict',
          proposedChanges,
        };
      }

      const dateMoved =
        matchedExisting.date !== createDto.date ||
        (matchedExisting.endDate ?? undefined) !== (createDto.endDate ?? undefined);
      const keyChanged = matchedExisting.date !== createDto.date;

      const reconciledHoliday = createHolidayEntity(
        context.tenantId,
        schoolId,
        yearId,
        matchedExisting.holidayId,
        {
          name: createDto.name,
          date: createDto.date,
          endDate: createDto.endDate,
          holidayType: createDto.holidayType,
          affectsStudents: incomingAffectsStudents,
          affectsStaff: incomingAffectsStaff,
          source: validatedSource,
          importedFingerprint: computeHolidayFingerprint({
            name: createDto.name,
            date: createDto.date,
            endDate: createDto.endDate,
            holidayType: createDto.holidayType,
            affectsStudents: incomingAffectsStudents,
            affectsStaff: incomingAffectsStaff,
          }),
          createdAt: matchedExisting.createdAt,
          createdBy: matchedExisting.createdBy,
          updatedAt: now,
          updatedBy: context.userId,
          version: (matchedExisting.version ?? 1) + 1,
        },
      );

      if (keyChanged) {
        // S1: atomic move via TransactWrite — Put(newKey, attribute_not_exists(entityKey))
        // + Delete(oldKey, holidayId = :holidayId). Never clobbers an existing holiday at
        // the target date and never loses the old row on failure.
        const oldKey = `SCHOOL#${schoolId}#YEAR#${yearId}#HOLIDAY#${matchedExisting.date}`;
        const newKey = reconciledHoliday.entityKey;
        try {
          await this.dynamoDBClient.transactWrite(client, [
            {
              Put: {
                TableName: this.dynamoDBClient.getTableName(),
                Item: reconciledHoliday,
                ConditionExpression: 'attribute_not_exists(entityKey)',
              },
            },
            {
              Delete: {
                TableName: this.dynamoDBClient.getTableName(),
                Key: { tenantId: context.tenantId, entityKey: oldKey },
                ConditionExpression: 'holidayId = :holidayId',
                ExpressionAttributeValues: { ':holidayId': matchedExisting.holidayId },
              },
            },
          ]);
        } catch (err: any) {
          if (err?.name === 'TransactionCanceledException') {
            const reasons: Array<{ Code?: string }> = err?.CancellationReasons ?? [];
            const putFailed = reasons[0]?.Code === 'ConditionalCheckFailed';
            const deleteFailed = reasons[1]?.Code === 'ConditionalCheckFailed';

            if (putFailed || !deleteFailed) {
              const conflicting =
                (await this.dynamoDBClient.getItem<Holiday>(client, context.tenantId, newKey, true)) ??
                existingRows.find((h) => h.date === createDto.date) ??
                null;
              if (putFailed || conflicting) {
                throw new ConflictException({
                  code: 'HOLIDAY_DATE_CONFLICT',
                  errorCode: 'HOLIDAY_DATE_CONFLICT',
                  message:
                    `Cannot move holiday "${matchedExisting.name}" from ${matchedExisting.date} to ` +
                    `${createDto.date}: date is already occupied by "${conflicting?.name ?? 'another holiday'}".`,
                  details: {
                    movingHoliday: this.toHolidayResponse(matchedExisting),
                    conflictingHoliday: conflicting ? this.toHolidayResponse(conflicting) : null,
                    proposedDate: createDto.date,
                    ...(createDto.endDate ? { proposedEndDate: createDto.endDate } : {}),
                  },
                });
              }
            }

            if (deleteFailed) {
              throw new ConflictException({
                code: 'HOLIDAY_CONCURRENT_MODIFICATION',
                errorCode: 'HOLIDAY_CONCURRENT_MODIFICATION',
                message:
                  `Holiday "${matchedExisting.name}" (${matchedExisting.holidayId}) changed concurrently during move.`,
                details: {
                  holidayId: matchedExisting.holidayId,
                  expectedDate: matchedExisting.date,
                },
              });
            }
          }
          throw err;
        }
      } else {
        await this.dynamoDBClient.putItem(client, reconciledHoliday);
      }

      const reconciledStatus: 'confirmed' | 'updated' | 'moved' = dateMoved
        ? 'moved'
        : matchedExisting.source?.status === 'provisional' &&
            validatedSource.status === 'confirmed'
          ? 'confirmed'
          : 'updated';

      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'HOLIDAY',
        targetEntityId: reconciledHoliday.holidayId,
        action: 'update',
        changes: [
          { field: 'yearId', oldValue: yearId, newValue: yearId },
          ...(matchedExisting.date !== createDto.date
            ? [{ field: 'date', oldValue: matchedExisting.date, newValue: createDto.date }]
            : []),
          ...((matchedExisting.endDate ?? null) !== (createDto.endDate ?? null)
            ? [{ field: 'endDate', oldValue: matchedExisting.endDate ?? null, newValue: createDto.endDate ?? null }]
            : []),
          { field: 'source', oldValue: matchedExisting.source ?? null, newValue: validatedSource },
          { field: 'reconciled', oldValue: null, newValue: reconciledStatus },
        ],
      });

      this.logger.log(
        `Holiday reconciled (${reconciledStatus}): ${reconciledHoliday.name} ` +
        `(${matchedExisting.date} -> ${createDto.date}) for year ${yearId}`,
      );

      return {
        ...this.toHolidayResponse(reconciledHoliday),
        reconciled: reconciledStatus,
        ...(dateMoved
          ? {
              movedFrom: {
                date: matchedExisting.date,
                ...(matchedExisting.endDate ? { endDate: matchedExisting.endDate } : {}),
              },
            }
          : {}),
      };
    }

    const holidayId = uuid();

    const holiday = createHolidayEntity(
      context.tenantId,
      schoolId,
      yearId,
      holidayId,
      {
        name: createDto.name,
        date: createDto.date,
        endDate: createDto.endDate,
        holidayType: createDto.holidayType,
        affectsStudents: incomingAffectsStudents,
        affectsStaff: incomingAffectsStaff,
        ...(validatedSource
          ? {
              source: validatedSource,
              importedFingerprint: computeHolidayFingerprint({
                name: createDto.name,
                date: createDto.date,
                endDate: createDto.endDate,
                holidayType: createDto.holidayType,
                affectsStudents: incomingAffectsStudents,
                affectsStaff: incomingAffectsStaff,
              }),
            }
          : {}),
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    if (validatedSource) {
      try {
        await this.dynamoDBClient.putItem(client, holiday, 'attribute_not_exists(entityKey)');
      } catch (err: any) {
        if (err?.name === 'ConditionalCheckFailedException') {
          const conflicting =
            (await this.dynamoDBClient.getItem<Holiday>(client, context.tenantId, holiday.entityKey, true)) ??
            existingRows.find((h) => h.date === createDto.date) ??
            null;
          throw new ConflictException({
            code: 'HOLIDAY_DATE_CONFLICT',
            errorCode: 'HOLIDAY_DATE_CONFLICT',
            message:
              `Cannot import holiday "${createDto.name}" on ${createDto.date}: ` +
              `date is already occupied by "${conflicting?.name ?? 'another holiday'}".`,
            details: {
              movingHoliday: this.toHolidayResponse(holiday),
              conflictingHoliday: conflicting ? this.toHolidayResponse(conflicting) : null,
              proposedDate: createDto.date,
              ...(createDto.endDate ? { proposedEndDate: createDto.endDate } : {}),
            },
          });
        }
        throw err;
      }
    } else {
      await this.dynamoDBClient.putItem(client, holiday);
    }

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'HOLIDAY',
      targetEntityId: holidayId,
      action: 'create',
      changes: [
        { field: 'yearId', oldValue: null, newValue: yearId },
        { field: 'name', oldValue: null, newValue: createDto.name },
        { field: 'date', oldValue: null, newValue: createDto.date },
        ...(createDto.endDate ? [{ field: 'endDate', oldValue: null, newValue: createDto.endDate }] : []),
        { field: 'holidayType', oldValue: null, newValue: createDto.holidayType },
        ...(validatedSource ? [{ field: 'source', oldValue: null, newValue: validatedSource }] : []),
      ],
    });

    this.logger.log(`Holiday created: ${holiday.name} (${createDto.date}) for year ${yearId}`);

    return {
      ...this.toHolidayResponse(holiday),
      ...(validatedSource ? { reconciled: 'created' as const } : {}),
    };
  }

  /**
   * List holidays for an academic year
   */
  async listHolidays(
    schoolId: string,
    yearId: string,
    context: RequestContext
  ): Promise<PaginatedResult<HolidayResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.query<Holiday>(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#YEAR#${yearId}#HOLIDAY#`,
      'entityType = :entityType',
      { ':entityType': 'HOLIDAY' },
      undefined,
      100
    );

    // Sort by date
    const sorted = result.items.sort((a, b) => 
      new Date(a.date).getTime() - new Date(b.date).getTime()
    );

    return {
      items: sorted.map(h => this.toHolidayResponse(h)),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Delete holiday
   */
  async deleteHoliday(
    schoolId: string,
    yearId: string,
    holidayId: string,
    context: RequestContext
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    
    // Find the holiday first to get the date for the key
    const holidays = await this.listHolidays(schoolId, yearId, context);
    const holiday = holidays.items.find(h => h.holidayId === holidayId);
    
    if (!holiday) {
      throw new NotFoundException('Holiday not found');
    }

    await this.dynamoDBClient.deleteItem(
      client,
      context.tenantId,
      `SCHOOL#${schoolId}#YEAR#${yearId}#HOLIDAY#${holiday.date}`
    );

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'HOLIDAY',
      targetEntityId: holidayId,
      action: 'delete',
      changes: [
        { field: 'yearId', oldValue: yearId, newValue: null },
        { field: 'name', oldValue: holiday.name, newValue: null },
        { field: 'date', oldValue: holiday.date, newValue: null },
        { field: 'holidayType', oldValue: holiday.holidayType, newValue: null },
      ],
    });

    this.logger.log(`Holiday deleted: ${holidayId}`);
  }

  // ============================================
  // Validation helpers
  // ============================================

  /**
   * S0.12: ensure a candidate [startDate, endDate] range does not overlap
   * any existing AY for this school. Inclusive-bounds overlap test:
   *
   *     a.start <= b.end && b.start <= a.end
   *
   * Pass `excludeYearId` when validating during an update so the AY being
   * updated isn't compared against itself. ISO YYYY-MM-DD strings sort
   * lexicographically, so string comparison is correct for date comparisons.
   */
  private async validateNoDateRangeOverlap(
    schoolId: string,
    startDate: string,
    endDate: string,
    excludeYearId: string | undefined,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    for (const other of await this.yearRows(client, schoolId, context)) {
      if (excludeYearId && other.yearId === excludeYearId) continue;
      const overlaps = startDate <= other.endDate && other.startDate <= endDate;
      if (overlaps) {
        throw new BadRequestException({
          message:
            `Academic year date range [${startDate} .. ${endDate}] overlaps ` +
            `with existing AY "${other.name}" [${other.startDate} .. ${other.endDate}]. ` +
            `Two AYs can have overlapping statuses during cross-year transitions, ` +
            `but the calendar date ranges themselves must be disjoint.`,
          errorCode: 'AY_DATE_RANGE_OVERLAP',
          details: {
            conflictingYearId: other.yearId,
            conflictingYearName: other.name,
            conflictingStartDate: other.startDate,
            conflictingEndDate: other.endDate,
            requestedStartDate: startDate,
            requestedEndDate: endDate,
          },
        });
      }
    }
  }

  /**
   * CF-04: ensure a candidate [startDate, endDate] range does not overlap
   * any other active grading period in the same academic year.
   */
  private async validateNoTermOverlap(
    schoolId: string,
    yearId: string,
    startDate: string,
    endDate: string,
    excludeTermId: string | undefined,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let exclusiveStartKey: Record<string, any> | undefined;
    const MAX_PAGES = 20;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.query<GradingPeriod>(
        client,
        context.tenantId,
        `SCHOOL#${schoolId}#YEAR#${yearId}#TERM#`,
        'entityType = :entityType',
        { ':entityType': 'TERM' },
        undefined,
        100,
        exclusiveStartKey,
      );
      for (const other of result.items ?? []) {
        if (other.entityType !== 'TERM') continue;
        if (other.isActive === false) continue;
        if (excludeTermId && other.termId === excludeTermId) continue;
        const overlaps = startDate <= other.endDate && other.startDate <= endDate;
        if (overlaps) {
          throw new BadRequestException({
            code: 'TERM_DATE_RANGE_OVERLAP',
            errorCode: 'TERM_DATE_RANGE_OVERLAP',
            message:
              `Term date range [${startDate} .. ${endDate}] overlaps with ` +
              `existing term "${other.name}" [${other.startDate} .. ${other.endDate}].`,
            details: {
              conflictingTermId: other.termId,
              conflictingTermName: other.name,
              conflictingStartDate: other.startDate,
              conflictingEndDate: other.endDate,
              requestedStartDate: startDate,
              requestedEndDate: endDate,
            },
          });
        }
      }
      if (!result.lastEvaluatedKey) break;
      exclusiveStartKey = JSON.parse(
        Buffer.from(result.lastEvaluatedKey, 'base64').toString(),
      );
    }
  }

  // ============================================
  // Response Mappers
  // ============================================

  /**
   * Whether this tenant shows Bikram Sambat dates. A gregorian tenant's years
   * carry no computed BS dates; a stored hint is still returned as written.
   * An unreadable setting keeps the earlier behaviour (computed BS).
   */
  private async showsBsDates(context: RequestContext): Promise<boolean> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const settings = await this.dynamoDBClient.getItem<WorkspaceSettings>(client, context.tenantId, EntityKeyBuilder.workspaceSettings());
      const regional = typeof settings?.regional === 'string' ? JSON.parse(settings.regional) : settings?.regional;
      return regional?.defaultCalendarSystem ? regional.defaultCalendarSystem === 'bikram_sambat' : true;
    } catch {
      return true;
    }
  }

  private async yearResponse(year: AcademicYear, context: RequestContext): Promise<AcademicYearResponseDto> {
    return this.toAcademicYearResponse(year, await this.showsBsDates(context));
  }

  private toAcademicYearResponse(year: AcademicYear, computeBs = true): AcademicYearResponseDto {
    const bs = this.computeBsDatesOnRead(year, computeBs);
    return {
      yearId: year.yearId,
      schoolId: year.schoolId,
      name: year.name,
      shortName: year.shortName,
      startDate: year.startDate,
      endDate: year.endDate,
      startDateBS: bs.startDateBS,
      endDateBS: bs.endDateBS,
      status: year.status,
      isCurrent: year.isCurrent,
      calendarType: year.calendarType,
      ...(year.rolledOverFromYearId ? { rolledOverFromYearId: year.rolledOverFromYearId } : {}),
      ...(year.enrollmentsClosedAt ? { enrollmentsClosedAt: year.enrollmentsClosedAt } : {}),
      createdAt: year.createdAt,
      updatedAt: year.updatedAt,
    };
  }

  /**
   * Compute BS date strings for a year on read. Preference order:
   *   1. Stored display hint (year.startDateBS / year.endDateBS)
   *   2. Computed from year.startDate / year.endDate via gregorianToBs
   *   3. undefined (BS year out of supported range or conversion error)
   */
  private computeBsDatesOnRead(year: AcademicYear, computeBs = true): {
    startDateBS?: string;
    endDateBS?: string;
  } {
    const fmt = (bs: { year: number; month: number; day: number }) =>
      `${bs.year}/${String(bs.month).padStart(2, '0')}/${String(bs.day).padStart(2, '0')}`;
    let startDateBS = year.startDateBS;
    let endDateBS = year.endDateBS;
    if (!computeBs) return { startDateBS, endDateBS };
    try {
      if (!startDateBS && year.startDate) startDateBS = fmt(gregorianToBs(year.startDate));
      if (!endDateBS && year.endDate) endDateBS = fmt(gregorianToBs(year.endDate));
    } catch {
      // BS year out of range — leave as stored (may be undefined).
    }
    return { startDateBS, endDateBS };
  }

  private toGradingPeriodResponse(period: GradingPeriod): GradingPeriodResponseDto {
    return {
      termId: period.termId,
      yearId: period.yearId,
      schoolId: period.schoolId,
      name: period.name,
      shortName: period.shortName,
      termType: period.termType,
      sequence: period.sequence,
      startDate: period.startDate,
      endDate: period.endDate,
      gradesDueDate: period.gradesDueDate,
      reportCardDate: period.reportCardDate,
      examStartDate: period.examStartDate,
      examEndDate: period.examEndDate,
      isActive: period.isActive,
      academicSessionId: period.academicSessionId,
      createdAt: period.createdAt,
      updatedAt: period.updatedAt,
    };
  }

  /**
   * CF-03 — public entry point called by CalendarDateService.generateCalendar
   * to re-sync a term's exam window onto freshly generated CalendarDate rows.
   */
  async resyncTermExamWindow(
    schoolId: string,
    academicYearId: string,
    term: { termId: string; name: string; examStartDate?: string; examEndDate?: string },
    context: RequestContext,
    options: { hidden?: boolean } = {},
  ): Promise<{ added: number; removed: number; skipped: number; updated: number }> {
    if (!term.examStartDate || !term.examEndDate) {
      return { added: 0, removed: 0, skipped: 0, updated: 0 };
    }
    return this.syncExamWindowEvents(
      schoolId,
      academicYearId,
      term.termId,
      term.name,
      undefined,
      undefined,
      term.examStartDate,
      term.examEndDate,
      context,
      options,
    );
  }

  /**
   * Sprint S2.1 + Gate 1 CF-04 — scan [examStart, examEnd] for CalendarDate
   * rows carrying holidays, breaks, multi-day blocks, or school closures, plus
   * any standalone Holiday entities for the year. Non-blocking advisory warnings
   * with stable codes (`EXAM_OVERLAPS_HOLIDAY`, `EXAM_OVERLAPS_BREAK`,
   * `EXAM_OVERLAPS_BLOCK`, `EXAM_OVERLAPS_CLOSURE`).
   */
  private async findHolidayOverlaps(
    schoolId: string,
    academicYearId: string,
    examStart: string,
    examEnd: string,
    context: RequestContext,
  ): Promise<HolidayOverlapWarning[]> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const warnings: HolidayOverlapWarning[] = [];
      const holidayDatesFlagged = new Set<string>();

      const CLOSURE_EVENT_TYPES = new Set([
        'weather_day',
        'student_holiday',
        'non_instructional_day',
        'teacher_only',
        'in_service',
      ]);

      const cursor = new Date(examStart + 'T12:00:00Z');
      const stop = new Date(examEnd + 'T12:00:00Z');
      while (cursor <= stop) {
        const date = cursor.toISOString().split('T')[0];
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        const row = await this.dynamoDBClient.getItem<CalendarDate>(
          client,
          context.tenantId,
          CalendarDateKeyBuilder.calendarDate(schoolId, date),
        );
        if (!row) continue;
        const events = row.calendarEvents ?? [];

        const holidayEvent = events.find((e: CalendarEvent) => e.eventType === 'holiday');
        if (holidayEvent) {
          const name = holidayEvent.description ?? row.blockName ?? 'Holiday';
          holidayDatesFlagged.add(date);
          warnings.push({
            code: 'EXAM_OVERLAPS_HOLIDAY',
            date,
            holidayName: name,
            label: name,
            eventType: 'holiday',
            ...(row.blockId ? { blockId: row.blockId } : {}),
          });
          continue;
        }

        const breakEvent = events.find((e: CalendarEvent) => e.eventType === 'break');
        if (breakEvent) {
          const name = breakEvent.description ?? row.blockName ?? 'Break';
          warnings.push({
            code: 'EXAM_OVERLAPS_BREAK',
            date,
            holidayName: name,
            label: name,
            eventType: 'break',
            ...(row.blockId ? { blockId: row.blockId } : {}),
          });
          continue;
        }

        if (row.blockId && row.blockDescriptor !== 'exam_block') {
          const name = row.blockName ?? 'Calendar block';
          warnings.push({
            code: 'EXAM_OVERLAPS_BLOCK',
            date,
            holidayName: name,
            label: name,
            blockId: row.blockId,
          });
          continue;
        }

        const closureEvent = events.find(
          (e: CalendarEvent) =>
            CLOSURE_EVENT_TYPES.has(e.eventType) &&
            !(e.eventType === 'non_instructional_day' && row.isWeekend),
        );
        if (closureEvent) {
          const name = closureEvent.description ?? closureEvent.eventType;
          warnings.push({
            code: 'EXAM_OVERLAPS_CLOSURE',
            date,
            holidayName: name,
            label: name,
            eventType: closureEvent.eventType,
          });
        } else if (row.isInstructionalDay === false && !row.isWeekend) {
          const name = row.notes ?? 'School closure';
          warnings.push({
            code: 'EXAM_OVERLAPS_CLOSURE',
            date,
            holidayName: name,
            label: name,
          });
        }
      }

      // Also check standalone Holiday rows for this AY (they do not mutate CalendarDate rows).
      try {
        const holidaysResult = await this.dynamoDBClient.query<Holiday>(
          client,
          context.tenantId,
          `SCHOOL#${schoolId}#YEAR#${academicYearId}#HOLIDAY#`,
          'entityType = :entityType',
          { ':entityType': 'HOLIDAY' },
          undefined,
          100,
        );
        for (const h of holidaysResult.items ?? []) {
          if (h.entityType !== 'HOLIDAY' || !h.date) continue;
          const hStart = h.date;
          const hEnd = h.endDate ?? h.date;
          if (hStart <= examEnd && hEnd >= examStart) {
            const overlapStart = hStart > examStart ? hStart : examStart;
            const overlapEnd = hEnd < examEnd ? hEnd : examEnd;
            const c = new Date(overlapStart + 'T12:00:00Z');
            const s = new Date(overlapEnd + 'T12:00:00Z');
            while (c <= s) {
              const d = c.toISOString().split('T')[0];
              c.setUTCDate(c.getUTCDate() + 1);
              if (holidayDatesFlagged.has(d)) continue;
              holidayDatesFlagged.add(d);
              warnings.push({
                code: h.holidayType === 'break' ? 'EXAM_OVERLAPS_BREAK' : 'EXAM_OVERLAPS_HOLIDAY',
                date: d,
                holidayName: h.name,
                label: h.name,
                eventType: h.holidayType === 'break' ? 'break' : 'holiday',
              });
            }
          }
        }
      } catch {
        // Best-effort secondary check; CalendarDate warnings still stand.
      }

      warnings.sort((a, b) => a.date.localeCompare(b.date));

      if (warnings.length > 0) {
        this.logger.log(
          `Exam overlap detected: ${warnings.length} date(s) in range ` +
          `${examStart}..${examEnd}: [${warnings.map(w => `${w.date}:${w.code}`).join(', ')}]`,
        );
      }
      return warnings;
    } catch (err) {
      this.logger.warn(
        `findHolidayOverlaps failed for ${examStart}..${examEnd}: ${(err as Error).message}`,
      );
      return [];
    }
  }

  private async syncExamWindowEvents(
    schoolId: string,
    academicYearId: string,
    termId: string,
    termName: string,
    oldExamStart: string | undefined,
    oldExamEnd: string | undefined,
    newExamStart: string | undefined,
    newExamEnd: string | undefined,
    context: RequestContext,
    options: { termRenamed?: boolean; hidden?: boolean } = {},
  ): Promise<{ added: number; removed: number; skipped: number; updated: number }> {
    const enumerateRange = (start?: string, end?: string): string[] => {
      if (!start || !end) return [];
      const out: string[] = [];
      const cursor = new Date(start + 'T12:00:00Z');
      const stop = new Date(end + 'T12:00:00Z');
      while (cursor <= stop) {
        out.push(cursor.toISOString().split('T')[0]);
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
      return out;
    };

    const oldDates = new Set<string>(enumerateRange(oldExamStart, oldExamEnd));
    const newDates = new Set<string>(enumerateRange(newExamStart, newExamEnd));
    const toAdd = [...newDates].filter(d => !oldDates.has(d));
    const toRemove = [...oldDates].filter(d => !newDates.has(d));
    const toRefreshText = options.termRenamed
      ? [...newDates].filter(d => oldDates.has(d))
      : [];

    if (toAdd.length === 0 && toRemove.length === 0 && toRefreshText.length === 0) {
      return { added: 0, removed: 0, skipped: 0, updated: 0 };
    }

    let added = 0;
    let removed = 0;
    let skipped = 0;
    let updated = 0;
    let hidden = options.hidden ?? false;

    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      let resolvedSchoolDays: DayOfWeek[] | undefined;

      // A term's exam days hidden from families stay hidden when the dates move.
      // Days that leave are seen in the removals below; the days staying (or, on
      // a re-sync, the whole window) are read here.
      if (toAdd.length > 0) {
        for (const date of oldDates.size > 0 ? [...newDates].filter(d => oldDates.has(d)) : newDates) {
          if (hidden) break;
          const row = await this.dynamoDBClient.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
          hidden = !!row?.calendarEvents?.some(e => e.sourceTermId === termId && e.familiesSee === false);
        }
      }

      // === REMOVALS ===
      for (const date of toRemove) {
        try {
          const existing = await this.dynamoDBClient.getItem<CalendarDate>(
            client,
            context.tenantId,
            CalendarDateKeyBuilder.calendarDate(schoolId, date),
          );
          if (!existing) {
            skipped++;
            continue;
          }
          const filteredEvents = existing.calendarEvents.filter(
            e => !(e.eventType === 'exam_window' && e.sourceTermId === termId),
          );
          hidden ||= existing.calendarEvents.some(e => e.sourceTermId === termId && e.familiesSee === false);
          if (filteredEvents.length === existing.calendarEvents.length) {
            skipped++;
            continue;
          }
          if (filteredEvents.length === 0) {
            await this.dynamoDBClient.deleteItem(
              client,
              context.tenantId,
              CalendarDateKeyBuilder.calendarDate(schoolId, date),
            );
          } else {
            existing.calendarEvents = filteredEvents;
            existing.updatedAt = new Date().toISOString();
            existing.updatedBy = context.userId;
            await this.dynamoDBClient.putItem(client, existing);
          }
          removed++;
        } catch (err) {
          this.logger.warn(
            `Failed to remove exam_window from ${date} (term ${termId}): ${(err as Error).message}`,
          );
        }
      }

      // === RENAME TEXT REFRESH (CF-03) ===
      const expectedDescription = `${termName} exam`;
      for (const date of toRefreshText) {
        try {
          const existing = await this.dynamoDBClient.getItem<CalendarDate>(
            client,
            context.tenantId,
            CalendarDateKeyBuilder.calendarDate(schoolId, date),
          );
          if (!existing) {
            skipped++;
            continue;
          }
          let mutated = false;
          existing.calendarEvents = existing.calendarEvents.map(e => {
            if (e.eventType === 'exam_window' && e.sourceTermId === termId && e.description !== expectedDescription) {
              mutated = true;
              return { ...e, description: expectedDescription };
            }
            return e;
          });
          if (existing.gradingPeriodId === termId && existing.gradingPeriodName !== termName) {
            existing.gradingPeriodName = termName;
            mutated = true;
          }
          if (!mutated) {
            skipped++;
            continue;
          }
          existing.updatedAt = new Date().toISOString();
          existing.updatedBy = context.userId;
          await this.dynamoDBClient.putItem(client, existing);
          updated++;
        } catch (err) {
          this.logger.warn(
            `Failed to update exam_window text on ${date} (term ${termId}): ${(err as Error).message}`,
          );
        }
      }

      // === ADDITIONS ===
      for (const date of toAdd) {
        try {
          const existing = await this.dynamoDBClient.getItem<CalendarDate>(
            client,
            context.tenantId,
            CalendarDateKeyBuilder.calendarDate(schoolId, date),
          );
          const examEvent: CalendarEvent = {
            eventType: 'exam_window',
            description: expectedDescription,
            isAllDay: true,
            sourceTermId: termId,
            category: 'assessment',
            ...(hidden && { familiesSee: false }),
          };

          if (!existing) {
            if (!resolvedSchoolDays) {
              resolvedSchoolDays = await resolveSchoolDayNames(
                this.dynamoDBClient,
                client,
                context.tenantId,
                schoolId,
              );
            }
            const now = new Date().toISOString();
            const dayOfWeek = getDayOfWeek(date);
            const weekend = isWeekendDate(date, resolvedSchoolDays);
            const newRow = createCalendarDateEntity(context.tenantId, schoolId, {
              date,
              academicYearId,
              calendarEvents: [examEvent],
              // A weekend inside the exam dates stays closed; a make-up day opens it.
              isInstructionalDay: !weekend,
              isHoliday: false,
              isWeekend: weekend,
              dayOfWeek,
              gradingPeriodId: termId,
              gradingPeriodName: termName,
              createdAt: now,
              createdBy: context.userId,
              updatedAt: now,
              updatedBy: context.userId,
              version: 1,
            });
            await this.dynamoDBClient.putItem(client, newRow);
            added++;
          } else {
            const alreadyHasOurs = existing.calendarEvents.some(
              e => e.eventType === 'exam_window' && e.sourceTermId === termId,
            );
            if (alreadyHasOurs) {
              skipped++;
              continue;
            }
            existing.calendarEvents.push(examEvent);
            existing.updatedAt = new Date().toISOString();
            existing.updatedBy = context.userId;
            if (!existing.gradingPeriodId) {
              existing.gradingPeriodId = termId;
              existing.gradingPeriodName = termName;
            }
            await this.dynamoDBClient.putItem(client, existing);
            added++;
          }
        } catch (err) {
          this.logger.warn(
            `Failed to add exam_window to ${date} (term ${termId}): ${(err as Error).message}`,
          );
        }
      }

      this.logger.log(
        `Exam-window sync for term ${termId} (${termName}): added=${added} removed=${removed} updated=${updated} skipped=${skipped}`,
      );
    } catch (err) {
      this.logger.error(
        `Exam-window sync FAILED for term ${termId} (${termName}). ` +
        `Term row is correct but CalendarDate rows may be stale until next term update. ` +
        `error=${(err as Error).message}`,
      );
    }

    return { added, removed, skipped, updated };
  }

  /**
   * Sprint S1.2 — assert the exam window is inside the term range.
   *
   * Invariants enforced:
   *   - If examStartDate is set, it must be >= termStart.
   *   - If examEndDate is set, it must be <= termEnd.
   *   - If both are set, examStart <= examEnd.
   *   - If only one is set, it must still respect the term bound on that side.
   *     (We allow asymmetric configurations — operator might enter the start
   *      first and the end later.)
   *
   * ISO YYYY-MM-DD strings sort lexicographically, so string comparison is
   * correct for date math here.
   *
   * Throws BadRequestException with stable `errorCode: EXAM_DATES_OUT_OF_TERM_RANGE`
   * to give the frontend a hook for localized error messages.
   */
  private validateExamDateRange(
    termStart: string,
    termEnd: string,
    examStart: string | undefined,
    examEnd: string | undefined,
  ): void {
    if (examStart === undefined && examEnd === undefined) return;

    const violations: string[] = [];
    if (examStart !== undefined && examStart < termStart) {
      violations.push(`examStartDate (${examStart}) is before term startDate (${termStart})`);
    }
    if (examEnd !== undefined && examEnd > termEnd) {
      violations.push(`examEndDate (${examEnd}) is after term endDate (${termEnd})`);
    }
    if (examStart !== undefined && examEnd !== undefined && examEnd < examStart) {
      violations.push(`examEndDate (${examEnd}) is before examStartDate (${examStart})`);
    }

    if (violations.length > 0) {
      throw new BadRequestException({
        message:
          `Exam window is not inside the term range. ` +
          `Term: [${termStart} .. ${termEnd}]. Exam: [${examStart ?? '?'} .. ${examEnd ?? '?'}]. ` +
          violations.join('; ') + '.',
        errorCode: 'EXAM_DATES_OUT_OF_TERM_RANGE',
        details: {
          termStartDate: termStart,
          termEndDate: termEnd,
          examStartDate: examStart ?? null,
          examEndDate: examEnd ?? null,
          violations,
        },
      });
    }
  }

  /**
   * Map GradingPeriod termType + sequence to Ed-Fi TermDescriptor
   * for auto-created AcademicSession entities.
   */
  private mapTermTypeToDescriptor(termType: string, sequence: number): TermDescriptor {
    switch (termType) {
      case 'semester':
        return sequence === 1 ? 'fall_semester' : 'spring_semester';
      case 'quarter': {
        const quarters: TermDescriptor[] = ['first_quarter', 'second_quarter', 'third_quarter', 'fourth_quarter'];
        return quarters[sequence - 1] || 'first_quarter';
      }
      case 'trimester': {
        const trimesters: TermDescriptor[] = ['first_quarter', 'second_quarter', 'third_quarter'];
        return trimesters[sequence - 1] || 'first_quarter';
      }
      default:
        return 'year_round';
    }
  }

  private toHolidayResponse(holiday: Holiday): HolidayResponseDto {
    return {
      holidayId: holiday.holidayId,
      yearId: holiday.yearId,
      schoolId: holiday.schoolId,
      name: holiday.name,
      date: holiday.date,
      endDate: holiday.endDate,
      holidayType: holiday.holidayType,
      affectsStudents: holiday.affectsStudents,
      affectsStaff: holiday.affectsStaff,
      ...(holiday.source ? { source: holiday.source } : {}),
      createdAt: holiday.createdAt,
    };
  }
}

/**
 * #1719: the days a date change takes out of the year, up to today (no
 * attendance exists later): from the old start up to the new start, and from
 * after the new end through the old end.
 */
export function datesLeftOutside(oldStart: string, oldEnd: string, newStart: string, newEnd: string, today: string): string[] {
  const days: string[] = [];
  const add = (from: string, to: string) => {
    for (let d = from; d <= to && d <= today; d = nextDay(d)) days.push(d);
  };
  if (newStart > oldStart) add(oldStart, previousDay(newStart));
  if (newEnd < oldEnd) add(nextDay(newEnd), oldEnd);
  return days;
}

function shiftDay(iso: string, by: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
}
const nextDay = (iso: string) => shiftDay(iso, 1);
const previousDay = (iso: string) => shiftDay(iso, -1);
