/**
 * Calendar Date Service - CalendarDate CRUD and calendar generation
 *
 * The CalendarDate entity already exists. This service provides the
 * missing service layer for REST API exposure and calendar generation.
 */

import {
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  BadRequestException,
  forwardRef,
} from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { queryEveryPage } from '../common/services/query-pages';
import {
  CalendarDate,
  CalendarDateKeyBuilder,
  createCalendarDateEntity,
  type CalendarEvent,
  generateCalendarDatesForRange,
  calculateCalendarSummary,
  isWeekend as isWeekendDate,
} from '../common/entities/calendar-date.entity';
import { EntityKeyBuilder, RequestContext, PaginatedResult } from '../common/entities/base.entity';
import type { WorkspaceSettings } from '../common/entities/workspace-settings.entity';
import { localIsoDate } from '@app/common-utils';
import { resolveSchoolDayNames } from '../common/utils/school-week';
import {
  filterCalendarEventsForFamily,
  resolveViewerScopeFromDynamoDB,
  type FamilyViewerScope,
} from '../common/utils/calendar-audience';
import { assertMayHide, hasHiddenEvent, hiddenFromFamilies, keepFamilyMarks } from '../common/utils/calendar-family-marks';
import { assertValidHolidaySeedProvenance } from '../common/utils/holiday-seed-provenance';
import { AcademicYearsService } from '../academic-years/academic-years.service';
import { AcademicSessionService } from './academic-session.service';
import { CalendarService } from './calendar.service';
import type {
  CreateCalendarDateDto,
  UpdateCalendarDateDto,
  CalendarDateResponseDto,
  CalendarDateFilterDto,
  GenerateCalendarDto,
  BulkUpdateCalendarDatesDto,
  CalendarSummaryDto,
} from '@aibrains/shared-types';
import {
  normalizeGenerateCalendarDtoToAd,
  bsToGregorian,
  getBsMonthDays,
  bulkCalendarDates,
} from '@aibrains/shared-types';
import { BellSchedule, BellScheduleKeyBuilder } from '../common/entities/bell-schedule.entity';

// `partitionRowsBySource` was originally defined inline here for C3.8 merge
// mode. It moved to `../common/utils/calendar-date-partition.ts` in C4-followup
// so `CalendarBlockService.createBlock` can apply the same operator-vs-system
// rule. Import + re-export so the local call at `partitionCalendarDatesForMerge`
// stays in scope AND the existing C3.8 spec (which imports it from this module
// path) keeps working without churn.
import { partitionRowsBySource } from '../common/utils/calendar-date-partition';
export { partitionRowsBySource };

type WeekDaySeeder = (client: DynamoDBDocumentClient) => Promise<{
  years: Array<{ yearId: string; startDate: string; endDate: string }>;
  week: Awaited<ReturnType<typeof resolveSchoolDayNames>>;
}>;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BS_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** Response from calendar generation including warnings for data integrity issues */
export interface GenerateCalendarResult {
  calendarId: string;
  totalDays: number;
  instructionalDays: number;
  holidays: number;
  weekends: number;
  warnings: string[];
  sessions: Array<{
    sessionId: string;
    sessionName: string;
    instructionalDays: number;
  }>;
}

@Injectable()
export class CalendarDateService {
  private readonly logger = new Logger(CalendarDateService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    @Inject(forwardRef(() => AcademicYearsService))
    private readonly academicYearsService: AcademicYearsService,
    @Inject(forwardRef(() => AcademicSessionService))
    private readonly academicSessionService: AcademicSessionService,
    private readonly calendarService: CalendarService,
    private readonly auditedWrite: AuditedWriteService,
  ) {}

  // ============================================
  // Single CalendarDate Operations
  // ============================================

  /**
   * Create a single calendar date
   */
  async createCalendarDate(
    schoolId: string,
    academicYearId: string,
    createDto: CreateCalendarDateDto,
    context: RequestContext
  ): Promise<CalendarDateResponseDto> {
    const now = new Date().toISOString();
    const validatedEvents = createDto.calendarEvents.map((ev) => ({
      ...ev,
      ...(ev.source ? { source: assertValidHolidaySeedProvenance(ev.source) } : {}),
    }));
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Validate academic year exists
    await this.academicYearsService.getAcademicYear(schoolId, academicYearId, context);

    const bell = createDto.bellScheduleId
      ? await this.assertBellSchedule(client, schoolId, createDto.bellScheduleId, context)
      : undefined;

    const resolvedIsWeekend = createDto.isWeekend !== undefined
      ? createDto.isWeekend
      : isWeekendDate(
          createDto.date,
          await resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId),
        );

    const entityFor = (before?: CalendarEvent[]) => createCalendarDateEntity(context.tenantId, schoolId, {
      date: createDto.date,
      academicYearId,
      calendarId: createDto.calendarId,
      calendarEvents: keepFamilyMarks(before, validatedEvents),
      isInstructionalDay: createDto.isInstructionalDay,
      isHoliday: createDto.isHoliday ?? false,
      isWeekend: resolvedIsWeekend,
      dayOfWeek: this.getDayOfWeekFromDate(createDto.date),
      bellScheduleId: createDto.bellScheduleId,
      bellScheduleName: bell?.bellScheduleName,
      gradingPeriodId: createDto.gradingPeriodId,
      gradingPeriodName: createDto.gradingPeriodName,
      notes: createDto.notes,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });

    // The stored day is read only when it can matter: the request hides an
    // event, or the date already has a row whose marks must be kept.
    const readStored = async () => (await this.dynamoDBClient.getItem<CalendarDate>(
      client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, createDto.date),
    ))?.calendarEvents;
    const overwrite = async () => {
      const before = await readStored();
      await assertMayHide(context, before, validatedEvents);
      const entity = entityFor(before);
      await this.dynamoDBClient.putItem(client, entity);
      return entity;
    };

    let calendarDate: CalendarDate;
    if (hasHiddenEvent(validatedEvents as CalendarEvent[])) {
      calendarDate = await overwrite();
    } else {
      calendarDate = entityFor();
      try {
        await this.dynamoDBClient.putItem(client, calendarDate, 'attribute_not_exists(entityKey)');
      } catch (error) {
        if ((error as Error).name !== 'ConditionalCheckFailedException') throw error;
        calendarDate = await overwrite();
      }
    }

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'CALENDAR_DATE',
      targetEntityId: `${schoolId}::${createDto.date}`,
      action: 'create',
      changes: [
        { field: 'date', oldValue: null, newValue: createDto.date },
        { field: 'academicYearId', oldValue: null, newValue: academicYearId },
        { field: 'isInstructionalDay', oldValue: null, newValue: calendarDate.isInstructionalDay },
        { field: 'isHoliday', oldValue: null, newValue: calendarDate.isHoliday },
        { field: 'isWeekend', oldValue: null, newValue: calendarDate.isWeekend },
        { field: 'eventCount', oldValue: null, newValue: calendarDate.calendarEvents.length },
      ],
    });

    this.logger.log(`Calendar date created: ${createDto.date} for school ${schoolId}`);

    return this.toCalendarDateResponse(calendarDate);
  }

  /**
   * Get a single calendar date
   */
  async getCalendarDate(
    schoolId: string,
    date: string,
    context: RequestContext
  ): Promise<CalendarDateResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const calendarDate = await this.dynamoDBClient.getItem<CalendarDate>(
      client,
      context.tenantId,
      CalendarDateKeyBuilder.calendarDate(schoolId, date)
    );

    if (!calendarDate) {
      throw new NotFoundException(`Calendar date not found: ${date}`);
    }

    const familyScope = await this.getFamilyViewerScope(client, schoolId, context);
    return this.toCalendarDateResponse(calendarDate, familyScope);
  }

  /**
   * List calendar dates with filtering.
   *
   * CF-05: accepts `bsMonth=YYYY-MM` or AD `from`/`to` (or `startDate`/`endDate`),
   * validates `limit` (1..400) and `cursor`, and returns an opaque next cursor.
   * BE-PERM-0: filters events by audience when caller holds only Parent/Student roles.
   */
  async listCalendarDates(
    schoolId: string,
    params: Partial<CalendarDateFilterDto>,
    context: RequestContext
  ): Promise<PaginatedResult<CalendarDateResponseDto>> {
    const { effectiveStart, effectiveEnd } = this.resolveDateRange(params);

    const limit = params.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 400) {
      throw new BadRequestException({
        code: 'INVALID_LIMIT',
        errorCode: 'INVALID_LIMIT',
        message: '`limit` must be an integer between 1 and 400.',
      });
    }

    let afterDate: string | undefined;
    if (params.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(params.cursor, 'base64').toString('utf8'));
        if (typeof decoded?.afterDate !== 'string' || !ISO_DATE_RE.test(decoded.afterDate)) {
          throw new Error('bad cursor');
        }
        afterDate = decoded.afterDate;
      } catch {
        throw new BadRequestException({
          code: 'INVALID_CURSOR',
          errorCode: 'INVALID_CURSOR',
          message: 'Invalid pagination cursor.',
        });
      }
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const familyScope = await this.getFamilyViewerScope(client, schoolId, context);

    let items: CalendarDate[];

    if (params.academicYearId) {
      // ───── Fast path — GSI1 lookup scoped to the AY ─────
      const ayPk = `ACADYEAR#${params.academicYearId}`;
      // The year's key names no tenant or school, so the read has to.
      const filterParts: string[] = ['tenantId = :tenantId', 'schoolId = :schoolId'];
      const filterValues: Record<string, any> = {};

      if (effectiveStart) {
        filterParts.push('#dt >= :startDate');
        filterValues[':startDate'] = effectiveStart;
      }
      if (effectiveEnd) {
        filterParts.push('#dt <= :endDate');
        filterValues[':endDate'] = effectiveEnd;
      }

      const filterExpr = filterParts.join(' AND ');
      const filterNames = effectiveStart || effectiveEnd ? { '#dt': 'date' } : undefined;

      const collected: CalendarDate[] = [];
      let ddbCursor: any | undefined = undefined;
      const PAGE_SIZE = 400;
      const MAX_PAGES = 50;

      for (let i = 0; i < MAX_PAGES; i++) {
        const result = await this.dynamoDBClient.queryGSI<CalendarDate>(
          client,
          'GSI1',
          ayPk,
          undefined,
          'eq',
          filterExpr,
          { ...filterValues, ':tenantId': context.tenantId, ':schoolId': schoolId },
          filterNames,
          PAGE_SIZE,
          ddbCursor,
        );
        collected.push(...result.items.filter((d) => d.tenantId === context.tenantId && d.schoolId === schoolId));
        if (!result.hasMore || !result.lastEvaluatedKey) break;
        try {
          ddbCursor = JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString());
        } catch {
          break;
        }
      }
      items = collected;
    } else {
      // ───── School-prefix query with date range filter pushed down ─────
      const filterParts: string[] = ['entityType = :entityType'];
      const filterValues: Record<string, any> = { ':entityType': 'CALENDARDATE' };
      let filterNames: Record<string, string> | undefined;

      if (effectiveStart) {
        filterParts.push('#dt >= :startDate');
        filterValues[':startDate'] = effectiveStart;
        filterNames = { '#dt': 'date' };
      }
      if (effectiveEnd) {
        filterParts.push('#dt <= :endDate');
        filterValues[':endDate'] = effectiveEnd;
        filterNames = { '#dt': 'date' };
      }

      const collected: CalendarDate[] = [];
      let ddbCursor: Record<string, any> | undefined = undefined;
      const PAGE_SIZE = 400;
      const MAX_PAGES = 50;

      for (let i = 0; i < MAX_PAGES; i++) {
        const result = await this.dynamoDBClient.query<CalendarDate>(
          client,
          context.tenantId,
          CalendarDateKeyBuilder.calendarDatesPrefix(schoolId),
          filterParts.join(' AND '),
          filterValues,
          filterNames,
          PAGE_SIZE,
          ddbCursor,
        );
        collected.push(...result.items);
        if (!result.hasMore || !result.lastEvaluatedKey) break;
        try {
          ddbCursor = JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString());
        } catch {
          break;
        }
      }
      items = collected;
    }

    let filtered = items;

    if (effectiveStart) {
      filtered = filtered.filter(d => d.date >= effectiveStart);
    }
    if (effectiveEnd) {
      filtered = filtered.filter(d => d.date <= effectiveEnd);
    }
    if (params.eventType) {
      filtered = filtered.filter(d => {
        const visibleEvents = familyScope
          ? filterCalendarEventsForFamily(d.calendarEvents, familyScope)
          : d.calendarEvents;
        return visibleEvents.some(e => e.eventType === params.eventType);
      });
    }
    if (params.isInstructionalDay !== undefined) {
      filtered = filtered.filter(d => d.isInstructionalDay === params.isInstructionalDay);
    }
    if (params.isHoliday !== undefined) {
      filtered = filtered.filter(d => d.isHoliday === params.isHoliday);
    }

    filtered.sort((a, b) => a.date.localeCompare(b.date));

    if (afterDate) {
      filtered = filtered.filter(d => d.date > afterDate!);
    }

    const paginated = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const lastEvaluatedKey = hasMore && paginated.length > 0
      ? Buffer.from(JSON.stringify({ afterDate: paginated[paginated.length - 1].date })).toString('base64')
      : undefined;

    return {
      items: paginated.map(d => this.toCalendarDateResponse(d, familyScope)),
      lastEvaluatedKey,
      hasMore,
    };
  }

  /**
   * Update a single calendar date
   */
  async updateCalendarDate(
    schoolId: string,
    date: string,
    updateDto: UpdateCalendarDateDto,
    context: RequestContext,
    options: { skipAudit?: boolean; bell?: BellSchedule; weekDay?: WeekDaySeeder } = {},
  ): Promise<CalendarDateResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let existing = await this.dynamoDBClient.getItem<CalendarDate>(
      client,
      context.tenantId,
      CalendarDateKeyBuilder.calendarDate(schoolId, date)
    );

    // A bell is checked only when the date's id changes, and before anything is
    // written. Bulk update has already checked it (`options.bell`).
    const newBellId = updateDto.bellScheduleId;
    const bell = newBellId && (options.bell || newBellId !== existing?.bellScheduleId)
      ? options.bell ?? await this.assertBellSchedule(client, schoolId, newBellId, context)
      : undefined;

    // #1750: the calendar is sparse, so an ordinary day inside a year has no
    // row. Write the school week's plain day first, then apply the update.
    if (!existing) {
      existing = await this.seedWeekDay(client, schoolId, date, context, options.weekDay ?? this.weekDaySeeder(schoolId, context));
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];

    if (updateDto.calendarEvents) {
      const sent = updateDto.calendarEvents.map((ev) => ({
        ...ev,
        ...(ev.source ? { source: assertValidHolidaySeedProvenance(ev.source) } : {}),
      }));
      await assertMayHide(context, existing.calendarEvents, sent);
      const validatedEvents = keepFamilyMarks(existing.calendarEvents, sent);
      updates.push('calendarEvents = :calendarEvents');
      values[':calendarEvents'] = validatedEvents;
      changes.push({
        field: 'calendarEvents',
        oldValue: existing.calendarEvents.length,
        newValue: validatedEvents.length,
      });
    }
    if (updateDto.calendarId !== undefined) {
      updates.push('calendarId = :calendarId');
      values[':calendarId'] = updateDto.calendarId;
      changes.push({ field: 'calendarId', oldValue: existing.calendarId ?? null, newValue: updateDto.calendarId });
    }
    if (updateDto.isInstructionalDay !== undefined) {
      updates.push('isInstructionalDay = :isInstructionalDay');
      values[':isInstructionalDay'] = updateDto.isInstructionalDay;
      changes.push({
        field: 'isInstructionalDay',
        oldValue: existing.isInstructionalDay,
        newValue: updateDto.isInstructionalDay,
      });
    }
    if (updateDto.isHoliday !== undefined) {
      updates.push('isHoliday = :isHoliday');
      values[':isHoliday'] = updateDto.isHoliday;
      changes.push({ field: 'isHoliday', oldValue: existing.isHoliday, newValue: updateDto.isHoliday });
    }
    if (updateDto.isWeekend !== undefined) {
      updates.push('isWeekend = :isWeekend');
      values[':isWeekend'] = updateDto.isWeekend;
      changes.push({ field: 'isWeekend', oldValue: existing.isWeekend, newValue: updateDto.isWeekend });
    }
    const removes: string[] = [];
    if (updateDto.bellScheduleId === null) {
      removes.push('bellScheduleId', 'bellScheduleName');
      changes.push({ field: 'bellScheduleId', oldValue: existing.bellScheduleId ?? null, newValue: null });
    } else if (bell) {
      // The stored name is always the schedule's own, never the caller's.
      updates.push('bellScheduleId = :bellScheduleId', 'bellScheduleName = :bellScheduleName');
      values[':bellScheduleId'] = newBellId;
      values[':bellScheduleName'] = bell.bellScheduleName;
      changes.push({
        field: 'bellScheduleId',
        oldValue: existing.bellScheduleId ?? null,
        newValue: newBellId,
      });
    }
    if (updateDto.gradingPeriodId !== undefined) {
      updates.push('gradingPeriodId = :gradingPeriodId');
      values[':gradingPeriodId'] = updateDto.gradingPeriodId;
      changes.push({
        field: 'gradingPeriodId',
        oldValue: existing.gradingPeriodId ?? null,
        newValue: updateDto.gradingPeriodId,
      });
    }
    if (updateDto.gradingPeriodName !== undefined) {
      updates.push('gradingPeriodName = :gradingPeriodName');
      values[':gradingPeriodName'] = updateDto.gradingPeriodName;
    }
    if (updateDto.notes !== undefined) {
      updates.push('notes = :notes');
      values[':notes'] = updateDto.notes;
      changes.push({
        field: 'notes',
        oldValue: existing.notes ? '[present]' : null,
        newValue: updateDto.notes ? '[updated]' : null,
      });
    }

    if (updates.length === 0 && removes.length === 0) {
      return this.toCalendarDateResponse(existing);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;

    const updated = await this.dynamoDBClient.updateItem<CalendarDate>(
      client,
      context.tenantId,
      CalendarDateKeyBuilder.calendarDate(schoolId, date),
      `SET ${updates.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      values
    );

    if (!options.skipAudit) {
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'CALENDAR_DATE',
        targetEntityId: `${schoolId}::${date}`,
        action: 'update',
        changes,
      });
    }

    this.logger.log(`Calendar date updated: ${date}`);

    return this.toCalendarDateResponse(updated);
  }

  // ============================================
  // Bulk Operations
  // ============================================

  /**
   * Bulk create calendar dates
   */
  async bulkCreateCalendarDates(
    schoolId: string,
    academicYearId: string,
    dates: CreateCalendarDateDto[],
    context: RequestContext
  ): Promise<{ created: number }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.academicYearsService.getAcademicYear(schoolId, academicYearId, context);
    // Every named bell is read once and checked before any date is written.
    const bellNames = new Map<string, string>();
    for (const bellScheduleId of new Set(dates.map((item) => item.bellScheduleId))) {
      if (!bellScheduleId) continue;
      const bell = await this.assertBellSchedule(client, schoolId, bellScheduleId, context);
      bellNames.set(bellScheduleId, bell.bellScheduleName);
    }
    const dayNames = await resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId);
    const now = new Date().toISOString();

    const stored = new Map<string, CalendarEvent[] | undefined>();
    for (let i = 0; i < dates.length; i += 25) {
      await Promise.all(dates.slice(i, i + 25).map(async ({ date }) => {
        const row = await this.dynamoDBClient.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
        stored.set(date, row?.calendarEvents);
      }));
    }
    for (const item of dates) await assertMayHide(context, stored.get(item.date), item.calendarEvents);

    const validatedDates = dates.map((item) => createCalendarDateEntity(context.tenantId, schoolId, {
      date: item.date,
      academicYearId,
      calendarId: item.calendarId,
      calendarEvents: keepFamilyMarks(stored.get(item.date), item.calendarEvents.map((ev) => ({
        ...ev,
        ...(ev.source ? { source: assertValidHolidaySeedProvenance(ev.source) } : {}),
      }))),
      isInstructionalDay: item.isInstructionalDay,
      isHoliday: item.isHoliday ?? false,
      isWeekend: item.isWeekend !== undefined ? item.isWeekend : isWeekendDate(item.date, dayNames),
      dayOfWeek: this.getDayOfWeekFromDate(item.date),
      bellScheduleId: item.bellScheduleId,
      bellScheduleName: item.bellScheduleId ? bellNames.get(item.bellScheduleId) : undefined,
      gradingPeriodId: item.gradingPeriodId,
      gradingPeriodName: item.gradingPeriodName,
      notes: item.notes,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    }));

    const putRequests = validatedDates.map(item => ({
      PutRequest: { Item: item },
    }));

    await this.dynamoDBClient.batchWriteItems(client, putRequests);

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'CALENDAR_DATE',
      targetEntityId: academicYearId,
      action: 'create',
      changes: [
        { field: 'academicYearId', oldValue: null, newValue: academicYearId },
        { field: 'createdCount', oldValue: null, newValue: validatedDates.length },
      ],
    });

    this.logger.log(`Bulk created ${validatedDates.length} calendar dates for school ${schoolId}`);

    return { created: validatedDates.length };
  }

  /**
   * Bulk update calendar dates. `skipped` counts every requested day not
   * updated: a day with no calendar row, and a day whose write failed for any
   * other reason (logged as a warning, never fatal to the rest).
   */
  async bulkUpdateCalendarDates(
    schoolId: string,
    dto: BulkUpdateCalendarDatesDto,
    context: RequestContext
  ): Promise<{ updated: number; skipped: number }> {
    // S2: fail fast with 400 on invalid provenance before iterating per-date try/catch
    if (dto.updates.calendarEvents) {
      for (const ev of dto.updates.calendarEvents) {
        assertValidHolidaySeedProvenance(ev.source);
      }
    }
    // #1638 B6: an unknown or inactive bell refuses the whole request, not each day.
    const bell = dto.updates.bellScheduleId
      ? await this.assertBellSchedule(await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken), schoolId, dto.updates.bellScheduleId, context)
      : undefined;

    const dates = bulkCalendarDates(dto);
    const events = dto.updates.calendarEvents;
    if (hasHiddenEvent(events as CalendarEvent[] | undefined)) {
      // Refuse the whole request up front: a refusal inside the loop would only count as skipped.
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      for (const date of dates) {
        const row = await this.dynamoDBClient.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
        await assertMayHide(context, row?.calendarEvents, events);
      }
    }
    const weekDay = this.weekDaySeeder(schoolId, context);
    let updatedCount = 0;

    for (const date of dates) {
      try {
        await this.updateCalendarDate(schoolId, date, dto.updates, context, { skipAudit: true, bell, weekDay });
        updatedCount++;
      } catch (err) {
        this.logger.warn(`Failed to update calendar date ${date}: ${err}`);
      }
    }

    if (updatedCount > 0) {
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'CALENDAR_DATE',
        targetEntityId: `${schoolId}::bulk`,
        action: 'update',
        changes: [
          { field: 'requestedDates', oldValue: null, newValue: dates.length },
          ...(dto.from && dto.to
            ? [{ field: 'from', oldValue: null, newValue: dto.from }, { field: 'to', oldValue: null, newValue: dto.to }]
            : []),
          { field: 'updatedCount', oldValue: null, newValue: updatedCount },
          { field: 'updatedFields', oldValue: null, newValue: Object.keys(dto.updates) },
        ],
      });
    }

    return { updated: updatedCount, skipped: dates.length - updatedCount };
  }

  /** The day's row; the sparse calendar's plain week day is written first when it has none. */
  async ensureDayRow(schoolId: string, date: string, context: RequestContext): Promise<CalendarDate> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.dynamoDBClient.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
    return existing ?? this.seedWeekDay(client, schoolId, date, context, this.weekDaySeeder(schoolId, context));
  }

  /** Loads the school's years and week once, for every missing day of one request. */
  private weekDaySeeder(schoolId: string, context: RequestContext): WeekDaySeeder {
    let loaded: Promise<{ years: Array<{ yearId: string; startDate: string; endDate: string }>; week: Awaited<ReturnType<typeof resolveSchoolDayNames>> }> | undefined;
    return (client) => {
      loaded ??= (async () => ({
        years: (await this.academicYearsService.listAcademicYears(schoolId, context, 100)).items,
        week: await resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId),
      }))();
      return loaded;
    };
  }

  /**
   * The row an ordinary day of the school week would have had, written as
   * SYSTEM like the generator's rows. Refuses a day outside every year.
   */
  private async seedWeekDay(
    client: DynamoDBDocumentClient,
    schoolId: string,
    date: string,
    context: RequestContext,
    weekDay: WeekDaySeeder,
  ): Promise<CalendarDate> {
    const { years, week } = await weekDay(client);
    const year = years.find((y) => date >= y.startDate.slice(0, 10) && date <= y.endDate.slice(0, 10));
    if (!year) {
      throw new NotFoundException({
        code: 'DATE_OUTSIDE_SCHOOL_YEAR',
        message: `${date} is not in any academic year of this school.`,
        meta: { date },
      });
    }
    const now = new Date().toISOString();
    const weekend = isWeekendDate(date, week);
    const row = createCalendarDateEntity(context.tenantId, schoolId, {
      date,
      academicYearId: year.yearId,
      calendarEvents: [
        weekend
          ? { eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }
          : { eventType: 'instructional_day', isAllDay: true },
      ],
      isInstructionalDay: !weekend,
      isHoliday: false,
      isWeekend: weekend,
      dayOfWeek: this.getDayOfWeekFromDate(date),
      createdAt: now,
      createdBy: 'SYSTEM',
      updatedAt: now,
      updatedBy: 'SYSTEM',
      version: 1,
    });
    try {
      await this.dynamoDBClient.putItem(client, row, 'attribute_not_exists(entityKey)');
      return row;
    } catch (err) {
      if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') throw err;
      const raced = await this.dynamoDBClient.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
      if (!raced) throw err;
      return raced;
    }
  }

  /** A date may only name one of the school's active bell schedules. */
  private async assertBellSchedule(
    client: DynamoDBDocumentClient,
    schoolId: string,
    bellScheduleId: string,
    context: RequestContext,
  ): Promise<BellSchedule> {
    const bell = await this.dynamoDBClient.getItem<BellSchedule>(client, context.tenantId, BellScheduleKeyBuilder.bellSchedule(schoolId, bellScheduleId));
    if (!bell || bell.isActive === false) {
      throw new NotFoundException({ code: 'BELL_SCHEDULE_NOT_FOUND', message: 'This school has no active bell schedule with that id' });
    }
    return bell;
  }

  /**
   * Partition the year's CalendarDate rows for merge-mode regeneration.
   *
   * - `systemRowKeys`: entity keys of rows where BOTH `createdBy` and
   *   `updatedBy` equal `'SYSTEM'`. Safe to delete on regenerate — they
   *   were last written by the generator with no operator touch.
   * - `preservedDates`: AD date strings (`YYYY-MM-DD`) for the rows the
   *   operator either created from scratch or edited after generation.
   *   Generated rows for these dates are dropped so the operator's row
   *   wins.
   *
   * The "operator-touched" test is intentionally generous — any
   * deviation of either createdBy or updatedBy from `'SYSTEM'` counts —
   * so an operator who edits a single field on an auto-generated row
   * still keeps the row. Matches the spirit of "preserve overrides".
   */
  private async partitionCalendarDatesForMerge(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
  ): Promise<{ systemRowKeys: string[]; preservedDates: Set<string> }> {
    return partitionRowsBySource(await this.yearDates(schoolId, academicYearId, context));
  }

  /**
   * ACAD-7.B09 (#1294) — every CalendarDate row of the school and year, from
   * all pages of the school's dates (a 400-row read missed later overrides).
   */
  private async yearDates(schoolId: string, academicYearId: string, context: RequestContext): Promise<CalendarDate[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return queryEveryPage<CalendarDate>(
      this.dynamoDBClient, client, context.tenantId, CalendarDateKeyBuilder.calendarDatesPrefix(schoolId),
      'entityType = :entityType AND academicYearId = :yearId', { ':entityType': 'CALENDARDATE', ':yearId': academicYearId },
    );
  }

  async deleteCalendarDatesForYear(
    schoolId: string,
    academicYearId: string,
    context: RequestContext
  ): Promise<{ deleted: number }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const toDelete = await this.yearDates(schoolId, academicYearId, context);

    if (toDelete.length === 0) {
      return { deleted: 0 };
    }

    const deleteRequests = toDelete.map(item => ({
      DeleteRequest: {
        Key: { tenantId: context.tenantId, entityKey: item.entityKey },
      },
    }));

    await this.dynamoDBClient.batchWriteItems(client, deleteRequests);

    this.logger.log(`Deleted ${toDelete.length} calendar dates for school ${schoolId}, year ${academicYearId}`);

    return { deleted: toDelete.length };
  }

  // ============================================
  // Calendar Generation (Task 2.5)
  // ============================================

  /**
   * Generate calendar dates for an academic year.
   *
   * CF-01: reads the school's configured `schoolDays` when `dto.schoolDays` is
   * omitted (falling back to archetype defaults, then Mon–Fri).
   * CF-03: re-syncs active grading periods' exam windows onto the generated rows.
   */
  async generateCalendar(
    schoolId: string,
    yearId: string,
    dto: GenerateCalendarDto,
    context: RequestContext
  ): Promise<GenerateCalendarResult> {
    const warnings: string[] = [];

    // C3.6 — normalize BS-or-AD inputs to AD before the generator runs.
    // `bsToGregorian` (via resolveAdDate) is TZ-safe as of shared-types 0.45.0.
    const ad = normalizeGenerateCalendarDtoToAd(dto);
    // S2: validate every client-supplied holiday/break provenance against HOLIDAY_SEEDS
    const validatedHolidays = ad.holidays?.map((h) => ({
      ...h,
      ...(h.source ? { source: assertValidHolidaySeedProvenance(h.source) } : {}),
    }));
    const validatedBreaks = ad.breaks?.map((b) => ({
      ...b,
      ...(b.source ? { source: assertValidHolidaySeedProvenance(b.source) } : {}),
    }));
    const mode = ad.mode;
    this.logger.log(
      `generateCalendar: schoolId=${schoolId} yearId=${yearId} mode=${mode} ` +
      `window=${ad.startDate}..${ad.endDate}`,
    );

    // 1. Validate academic year exists
    await this.academicYearsService.getAcademicYear(schoolId, yearId, context);

    // 2. Get or create default Calendar entity (Ed-Fi: Calendar → CalendarDate)
    const calendar = await this.calendarService.getOrCreateDefaultCalendar(
      schoolId,
      yearId,
      context
    );

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // CF-01 — resolve school week from school configuration when omitted.
    const resolvedSchoolDays = await resolveSchoolDayNames(
      this.dynamoDBClient,
      client,
      context.tenantId,
      schoolId,
      ad.schoolDays,
    );

    // Both modes rewrite days: keep what was hidden from families on them.
    const hiddenDays = (await this.yearDates(schoolId, yearId, context)).filter((row) => hasHiddenEvent(row.calendarEvents));

    // 3. Snapshot existing rows so we can either fully replace (Danger Zone)
    //    or merge — preserving operator-touched rows.
    let preservedDates = new Set<string>();
    let preservedCount = 0;
    if (mode === 'replace') {
      const { deleted } = await this.deleteCalendarDatesForYear(schoolId, yearId, context);
      this.logger.log(
        `generateCalendar(replace): deleted=${deleted} (operator overrides destroyed)`,
      );
    } else {
      const partition = await this.partitionCalendarDatesForMerge(schoolId, yearId, context);
      if (partition.systemRowKeys.length > 0) {
        const deleteRequests = partition.systemRowKeys.map(key => ({
          DeleteRequest: { Key: { tenantId: context.tenantId, entityKey: key } },
        }));
        await this.dynamoDBClient.batchWriteItems(client, deleteRequests);
      }
      preservedDates = partition.preservedDates;
      preservedCount = preservedDates.size;
      this.logger.log(
        `generateCalendar(merge): deleted=${partition.systemRowKeys.length} system rows; ` +
        `preserved=${preservedCount} operator rows`,
      );
    }

    // 4. Generate dates using existing utility (AD inputs)
    let calendarDates = generateCalendarDatesForRange(
      context.tenantId,
      schoolId,
      yearId,
      ad.startDate,
      ad.endDate,
      {
        defaultBellScheduleId: ad.defaultBellScheduleId,
        schoolDays: resolvedSchoolDays,
        holidays: validatedHolidays,
        breaks: validatedBreaks,
      }
    );

    // In merge mode, drop generated rows for any date with a preserved
    // operator row — the operator's row wins.
    if (mode === 'merge' && preservedDates.size > 0) {
      const before = calendarDates.length;
      calendarDates = calendarDates.filter(cd => !preservedDates.has(cd.date));
      this.logger.debug(
        `generateCalendar(merge): yielded ${before - calendarDates.length} ` +
        `generated rows to preserved operator rows`,
      );
    }

    for (const old of hiddenDays) {
      const next = calendarDates.find((cd) => cd.date === old.date);
      if (next) next.calendarEvents = keepFamilyMarks(old.calendarEvents, next.calendarEvents, { renames: false });
    }

    // 5. Set calendarId on each generated date
    calendarDates.forEach(cd => {
      cd.calendarId = calendar.calendarId;
    });

    // 6. Bulk insert
    const putRequests = calendarDates.map(item => ({
      PutRequest: { Item: item },
    }));
    if (putRequests.length > 0) {
      await this.dynamoDBClient.batchWriteItems(client, putRequests);
    }

    // 6b. CF-03 — re-sync exam windows from active grading periods onto the
    //     freshly generated CalendarDate rows. Idempotent: merge-preserved
    //     dates that already carry the term's exam_window are left intact.
    if (
      typeof this.academicYearsService.listGradingPeriods === 'function' &&
      typeof this.academicYearsService.resyncTermExamWindow === 'function'
    ) {
      try {
        const termsResult = await this.academicYearsService.listGradingPeriods(schoolId, yearId, context);
        for (const term of termsResult.items ?? []) {
          if (term.examStartDate && term.examEndDate) {
            await this.academicYearsService.resyncTermExamWindow(
              schoolId,
              yearId,
              {
                termId: term.termId,
                name: term.name,
                examStartDate: term.examStartDate,
                examEndDate: term.examEndDate,
              },
              context,
              // The rows that carried the mark may just have been regenerated.
              ...(hiddenDays.some((d) => d.calendarEvents.some((e) => e.sourceTermId === term.termId && hiddenFromFamilies(e))) ? [{ hidden: true }] as const : []),
            );
          }
        }
      } catch (err) {
        this.logger.warn(
          `Exam-window re-sync during generateCalendar failed for school ${schoolId}, year ${yearId}: ${(err as Error).message}`,
        );
        warnings.push('Exam windows could not be re-synced automatically after calendar generation.');
      }
    }

    // 7. Sync session instructional day counts (Ed-Fi: Session.totalInstructionalDays)
    const sessionSummaries: Array<{
      sessionId: string;
      sessionName: string;
      instructionalDays: number;
    }> = [];

    try {
      const sessionsResult = await this.academicSessionService.listSessions(schoolId, context, yearId);
      const sessions = sessionsResult.items || [];

      if (sessions.length === 0) {
        warnings.push('No academic sessions found for this year. Create sessions to track per-term instructional days.');
      }

      // A merge keeps operator rows, which the generated list leaves out.
      const yearRows = preservedDates.size > 0 ? await this.yearDates(schoolId, yearId, context) : calendarDates;
      const sortedSessions = [...sessions].sort((a, b) => a.beginDate.localeCompare(b.beginDate));
      const countedDates = new Set<string>();

      for (const session of sortedSessions) {
        const sessionDates = yearRows.filter(
          cd => cd.date >= session.beginDate &&
                cd.date <= session.endDate &&
                cd.isInstructionalDay &&
                !countedDates.has(cd.date)
        );
        const count = sessionDates.length;
        sessionDates.forEach(cd => countedDates.add(cd.date));

        await this.academicSessionService.updateInstructionalDays(
          schoolId, session.academicSessionId, count, context
        );

        sessionSummaries.push({
          sessionId: session.academicSessionId,
          sessionName: session.sessionName,
          instructionalDays: count,
        });
      }

      // 8. Detect date-range overrun beyond sessions
      if (sessions.length > 0) {
        const lastSessionEnd = sessions.reduce(
          (max, s) => (s.endDate > max ? s.endDate : max),
          sessions[0].endDate,
        );

        if (ad.endDate > lastSessionEnd) {
          const orphanedDays = calendarDates.filter(cd => cd.date > lastSessionEnd).length;
          const orphanedInstructional = calendarDates.filter(
            cd => cd.date > lastSessionEnd && cd.isInstructionalDay
          ).length;
          warnings.push(
            `Calendar extends ${orphanedDays} days beyond the last session (ends ${lastSessionEnd}). ` +
            `${orphanedInstructional} instructional days are not assigned to any session.`
          );
        }

        // 9. Detect inter-session gaps
        const sorted = [...sessions].sort((a, b) => a.beginDate.localeCompare(b.beginDate));
        for (let i = 0; i < sorted.length - 1; i++) {
          const currentEnd = new Date(sorted[i].endDate + 'T12:00:00Z');
          const nextStart = new Date(sorted[i + 1].beginDate + 'T12:00:00Z');
          const gapDays = Math.floor((nextStart.getTime() - currentEnd.getTime()) / (1000 * 60 * 60 * 24)) - 1;

          if (gapDays > 2) {
            warnings.push(
              `${gapDays}-day gap between "${sorted[i].sessionName}" (ends ${sorted[i].endDate}) ` +
              `and "${sorted[i + 1].sessionName}" (starts ${sorted[i + 1].beginDate}).`
            );
          }
        }
      }
    } catch (err) {
      this.logger.error(`Session sync failed for school ${schoolId}: ${err}`);
      warnings.push(
        'Calendar generated successfully but session instructional day counts could not be updated. ' +
        'Please regenerate or contact support.'
      );
    }

    // 10. Calculate summary
    const summary = calculateCalendarSummary(calendarDates);
    const weekendCount = calendarDates.filter(d => d.isWeekend).length;

    this.logger.log(
      `Calendar generated for school ${schoolId}: ${summary.totalDays} total, ` +
      `${summary.instructionalDays} instructional, ${summary.holidays} holidays, ` +
      `${sessionSummaries.length} sessions synced, ${warnings.length} warnings`
    );

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'CALENDAR',
      targetEntityId: calendar.calendarId,
      action: 'create',
      severity: 'high',
      changes: [
        { field: 'academicYearId', oldValue: null, newValue: yearId },
        { field: 'startDate', oldValue: null, newValue: ad.startDate },
        { field: 'endDate', oldValue: null, newValue: ad.endDate },
        { field: 'schoolDays', oldValue: null, newValue: resolvedSchoolDays },
        { field: 'mode', oldValue: null, newValue: mode },
        { field: 'preservedOperatorRows', oldValue: null, newValue: preservedCount },
        { field: 'totalDays', oldValue: null, newValue: summary.totalDays },
        { field: 'instructionalDays', oldValue: null, newValue: summary.instructionalDays },
        { field: 'holidays', oldValue: null, newValue: summary.holidays },
        { field: 'weekends', oldValue: null, newValue: weekendCount },
        { field: 'sessionsSynced', oldValue: null, newValue: sessionSummaries.length },
      ],
    });

    return {
      calendarId: calendar.calendarId,
      totalDays: summary.totalDays,
      instructionalDays: summary.instructionalDays,
      holidays: summary.holidays,
      weekends: weekendCount,
      warnings,
      sessions: sessionSummaries,
    };
  }

  // ============================================
  // Statistics and Queries
  // ============================================

  /**
   * Get instructional day count in a date range
   */
  async getInstructionalDayCount(
    schoolId: string,
    startDate: string,
    endDate: string,
    context: RequestContext
  ): Promise<number> {
    const result = await this.listCalendarDates(schoolId, {
      startDate,
      endDate,
      isInstructionalDay: true,
    }, context);

    return result.items.length;
  }

  /**
   * Get calendar summary statistics.
   *
   * S0.5: when `academicYearId` is omitted, default to the school's current
   * academic year (resolved via AcademicYearsService.getCurrentAcademicYear).
   * Prior behavior returned a misleading "Academic year not found" 404 when
   * the query param was missing — see evidence §6 (F8).
   */
  /** The tenant's timezone from the workspace regional settings; undefined (UTC) when it cannot be read. */
  private async tenantTimeZone(context: RequestContext): Promise<string | undefined> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const settings = await this.dynamoDBClient.getItem<WorkspaceSettings>(client, context.tenantId, EntityKeyBuilder.workspaceSettings());
      return settings?.regional?.defaultTimezone;
    } catch {
      return undefined;
    }
  }

  async getCalendarStats(
    schoolId: string,
    academicYearId: string | undefined,
    context: RequestContext
  ): Promise<CalendarSummaryDto> {
    let resolvedYearId = academicYearId;
    if (!resolvedYearId) {
      const currentYear = await this.academicYearsService.getCurrentAcademicYear(
        schoolId,
        context,
      );
      resolvedYearId = currentYear.yearId;
    }
    const year = await this.academicYearsService.getAcademicYear(schoolId, resolvedYearId, context);

    const result = await this.listCalendarDates(schoolId, {
      academicYearId: resolvedYearId,
      limit: 400,
    }, context);

    const dates = result.items;
    // #1793: days passed and remaining count from the school's today, not the UTC day.
    const today = localIsoDate(await this.tenantTimeZone(context));

    const totalDays = dates.length;
    const instructionalDays = dates.filter(d => d.isInstructionalDay).length;
    const nonInstructionalDays = totalDays - instructionalDays;
    const holidays = dates.filter(d => d.isHoliday).length;
    const teacherOnlyDays = dates.filter(d =>
      d.calendarEvents?.some(e => e.eventType === 'teacher_only')
    ).length;

    const daysPassed = dates.filter(d => d.date <= today).length;
    const daysRemaining = dates.filter(d => d.date > today).length;
    const instructionalDaysPassed = dates.filter(d => d.isInstructionalDay && d.date <= today).length;
    const instructionalDaysRemaining = dates.filter(d => d.isInstructionalDay && d.date > today).length;
    const progressPercentage = totalDays > 0 ? Math.round((daysPassed / totalDays) * 100) : 0;

    // Upcoming events (next 10 non-instructional dates)
    const upcomingEvents = dates
      .filter(d => d.date > today && !d.isInstructionalDay && !d.isWeekend)
      .slice(0, 10)
      .map(d => ({
        date: d.date,
        eventType: d.calendarEvents?.[0]?.eventType ?? 'other' as const,
        description: d.calendarEvents?.[0]?.description,
      }));

    return {
      schoolId,
      academicYearId: resolvedYearId,
      academicYearName: year.name,
      totalDays,
      instructionalDays,
      nonInstructionalDays,
      holidays,
      teacherOnlyDays,
      daysPassed,
      daysRemaining,
      instructionalDaysPassed,
      instructionalDaysRemaining,
      progressPercentage,
      upcomingEvents,
    };
  }

  // ============================================
  // Private Helpers
  // ============================================

  private resolveDateRange(params: Partial<CalendarDateFilterDto>): {
    effectiveStart?: string;
    effectiveEnd?: string;
  } {
    const hasExplicitRange = !!(params.from || params.to || params.startDate || params.endDate);
    if (params.bsMonth && hasExplicitRange) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        errorCode: 'INVALID_DATE_RANGE',
        message: 'Send `bsMonth` or `from`/`to`, not both.',
      });
    }

    if (params.bsMonth) {
      const match = BS_MONTH_RE.exec(params.bsMonth);
      if (!match) {
        throw new BadRequestException({
          code: 'INVALID_BS_MONTH',
          errorCode: 'INVALID_BS_MONTH',
          message: '`bsMonth` must be formatted as YYYY-MM (e.g. 2083-08).',
        });
      }
      const bsYear = parseInt(match[1], 10);
      const bsMonth = parseInt(match[2], 10);
      try {
        const daysInMonth = getBsMonthDays(bsYear, bsMonth);
        return {
          effectiveStart: bsToGregorian(bsYear, bsMonth, 1),
          effectiveEnd: bsToGregorian(bsYear, bsMonth, daysInMonth),
        };
      } catch (err) {
        throw new BadRequestException({
          code: 'INVALID_BS_MONTH',
          errorCode: 'INVALID_BS_MONTH',
          message: (err as Error).message || 'Invalid BS month.',
        });
      }
    }

    const effectiveStart = params.from ?? params.startDate;
    const effectiveEnd = params.to ?? params.endDate;

    if (effectiveStart && !ISO_DATE_RE.test(effectiveStart)) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        errorCode: 'INVALID_DATE_RANGE',
        message: '`from`/`startDate` must be YYYY-MM-DD.',
      });
    }
    if (effectiveEnd && !ISO_DATE_RE.test(effectiveEnd)) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        errorCode: 'INVALID_DATE_RANGE',
        message: '`to`/`endDate` must be YYYY-MM-DD.',
      });
    }
    if (effectiveStart && effectiveEnd && effectiveStart > effectiveEnd) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        errorCode: 'INVALID_DATE_RANGE',
        message: '`from`/`startDate` must be on or before `to`/`endDate`.',
      });
    }

    return { effectiveStart, effectiveEnd };
  }

  private async getFamilyViewerScope(
    client: DynamoDBDocumentClient,
    schoolId: string,
    context: RequestContext,
  ): Promise<FamilyViewerScope | null> {
    return resolveViewerScopeFromDynamoDB(this.dynamoDBClient, client, schoolId, context);
  }

  private getDayOfWeekFromDate(dateString: string): 'sunday' | 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' {
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
    const date = new Date(dateString + 'T12:00:00Z');
    return days[date.getUTCDay()];
  }

  private toCalendarDateResponse(
    cd: CalendarDate,
    familyScope: FamilyViewerScope | null = null,
  ): CalendarDateResponseDto {
    const calendarEvents = familyScope
      ? filterCalendarEventsForFamily(cd.calendarEvents, familyScope)
      : cd.calendarEvents;

    return {
      calendarDateId: `${cd.schoolId}::${cd.date}`, // Composite key: globally unique, stable per school+date
      schoolId: cd.schoolId,
      academicYearId: cd.academicYearId,
      tenantId: cd.tenantId,
      date: cd.date,
      calendarEvents,
      calendarId: cd.calendarId,
      isInstructionalDay: cd.isInstructionalDay,
      isHoliday: cd.isHoliday,
      isWeekend: cd.isWeekend,
      dayOfWeek: cd.dayOfWeek,
      bellScheduleId: cd.bellScheduleId,
      bellScheduleName: cd.bellScheduleName,
      gradingPeriodId: cd.gradingPeriodId,
      gradingPeriodName: cd.gradingPeriodName,
      dayNumber: cd.dayNumber,
      instructionalDayNumber: cd.instructionalDayNumber,
      notes: familyScope ? undefined : cd.notes,
      blockId: cd.blockId,
      blockName: cd.blockName,
      blockDescriptor: cd.blockDescriptor,
      subEventName: cd.subEventName,
      createdAt: cd.createdAt,
      updatedAt: cd.updatedAt,
    };
  }
}
