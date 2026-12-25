/**
 * Calendar Block Service — Sprint C4 (Multi-Day Event Blocks)
 *
 * Operator-facing CRUD over the `CalendarBlock` umbrella entity + its
 * N child `CalendarDate` rows.
 *
 * Atomicity (C4.3.a):
 *   POST writes block + N child dates in a single TransactWriteItems
 *   call (DDB hard-cap = 100 items, which bounds the block length at
 *   ~99 days — comfortably above the longest real-world block, which
 *   is ~10 days for Dashain).
 *
 * Per-day override preservation (C4.4):
 *   PATCH only rewrites block-level fields. Existing child rows keep
 *   their per-day overrides (operator-edited `calendarEvents`, custom
 *   `bellScheduleId`, `notes`, etc.). The denormalized
 *   `blockName` / `blockDescriptor` fields on existing children are
 *   intentionally NOT rewritten on PATCH — operators sometimes hand-
 *   override the displayed name on a single day, and we don't want to
 *   silently stomp on that.
 *
 * Delete (C4.3.c):
 *   DELETE removes the block row and puts each child date back as a plain
 *   generated day of the school's week (an instructional day, or the weekly
 *   day off), in batches of 25 (BatchWriteItems hard-cap). Deleting the child
 *   rows instead left those dates with no CalendarDate row at all. A system
 *   holiday the block replaced is not brought back; re-apply it if needed.
 *
 * Audit (C4.6):
 *   Every write emits via `AuditedWriteService.emit`. Action codes
 *   are `'create'` / `'update'` / `'delete'`. The block_descriptor is
 *   carried in the changes[] for downstream filtering.
 */

import {
  BadRequestException,
  ConflictException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import {
  CalendarBlock,
  CalendarBlockKeyBuilder,
  computeChildDateCount,
  createCalendarBlockEntity,
  enumerateBlockDates,
} from '../common/entities/calendar-block.entity';
import {
  CalendarDate,
  CalendarDateKeyBuilder,
  createCalendarDateEntity,
  getDayOfWeek,
  isWeekend,
} from '../common/entities/calendar-date.entity';
import type { DayOfWeek } from '../common/entities/bell-schedule.entity';
import {
  EntityKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import { AcademicYearsService } from '../academic-years/academic-years.service';
import { partitionRowsBySource } from '../common/utils/calendar-date-partition';
import { resolveSchoolDayNames } from '../common/utils/school-week';
import {
  isStaffOnlyBlockEventType,
  resolveViewerScopeFromDynamoDB,
  type FamilyViewerScope,
} from '../common/utils/calendar-audience';
import { hasHiddenEvent, hiddenFromFamilies, keepFamilyMarks } from '../common/utils/calendar-family-marks';
import { assertValidHolidaySeedProvenance } from '../common/utils/holiday-seed-provenance';
import type {
  CreateCalendarBlockDto,
  UpdateCalendarBlockDto,
  CalendarBlockResponseDto,
  CalendarBlockListItemDto,
  CalendarBlockFilterDto,
} from '@aibrains/shared-types';

const TRANSACT_WRITE_LIMIT = 100;
const BATCH_WRITE_LIMIT = 25;
/**
 * Cap on block length. Merge-mode is split into two phases (C4-followup-2):
 *   Phase 1 — BatchWriteItem deletes (auto-chunks at 25, no IAM ceiling).
 *   Phase 2 — TransactWriteItems put of 1 block + N children = N+1 ops.
 * Setting N ≤ 45 keeps Phase 2 ≤ 46 ops, well under DDB's 100-op cap.
 * Real-world blocks are short (Dashain=9, Tihar=6, Summer=10), so 45 is
 * generous. The 45 ceiling was first set in PR #125 to fit an atomic
 * delete+put plan; we retain it now to leave headroom for swinging back
 * to atomic mode once IAM is widened (B0.1 follow-up).
 */
const MAX_BLOCK_DAYS = 45;

/*
 * A block closes its days unless it is something held during a school day:
 * an exam window, a school programme, a monthly test, an early release or a
 * late start (on the school's own days), or a make-up day (any day). A short
 * day's own bell is set per day with PATCH /calendar-dates/{date}.
 */
const HELD_ON_SCHOOL_DAYS = new Set(['exam_window', 'school_program', 'monthly_test', 'early_release', 'late_start']);

export function blockKeepsSchoolDay(childEventType: string, weekend: boolean): boolean {
  if (childEventType === 'make_up_day') return true;
  return HELD_ON_SCHOOL_DAYS.has(childEventType) && !weekend;
}

interface ChildRowSpec {
  blockId: string;
  academicYearId: string;
  blockName: string;
  blockDescriptor: CalendarBlock['blockDescriptor'];
  childEventType: string;
  source?: CalendarBlock['source'];
  subEvents?: CalendarBlock['subEvents'];
}

function buildChildRows(
  context: RequestContext,
  schoolId: string,
  spec: ChildRowSpec,
  childDates: string[],
  schoolDays: DayOfWeek[],
  now: string,
): CalendarDate[] {
  const subEventByDate = new Map<string, string>();
  for (const se of spec.subEvents ?? []) subEventByDate.set(se.date, se.name);
  return childDates.map((dateStr) => {
    const weekend = isWeekend(dateStr, schoolDays);
    return createCalendarDateEntity(context.tenantId, schoolId, {
      date: dateStr,
      academicYearId: spec.academicYearId,
      calendarEvents: [
        {
          eventType: spec.childEventType as any,
          description: spec.blockName,
          isAllDay: true,
          ...(spec.source ? { source: spec.source } : {}),
        },
      ],
      isInstructionalDay: blockKeepsSchoolDay(spec.childEventType, weekend),
      isHoliday: spec.childEventType === 'holiday',
      isWeekend: weekend,
      dayOfWeek: getDayOfWeek(dateStr),
      blockId: spec.blockId,
      blockName: spec.blockName,
      blockDescriptor: spec.blockDescriptor,
      subEventName: subEventByDate.get(dateStr),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });
  });
}

@Injectable()
export class CalendarBlockService {
  private readonly logger = new Logger(CalendarBlockService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
    @Inject(forwardRef(() => AcademicYearsService))
    private readonly academicYearsService: AcademicYearsService,
  ) {}

  // ------------------------------------------------------------------
  // CREATE — C4.3.a
  // ------------------------------------------------------------------

  async createBlock(
    dto: CreateCalendarBlockDto,
    context: RequestContext,
  ): Promise<CalendarBlockResponseDto> {
    // S2: validate holiday-seed provenance against canonical HOLIDAY_SEEDS
    const validatedSource = assertValidHolidaySeedProvenance(dto.source);

    // 1. Validate range + cardinality
    const childDates = enumerateBlockDates(dto.startDate, dto.endDate);
    if (childDates.length === 0) {
      throw new BadRequestException({
        errorCode: 'INVALID_DATE_RANGE',
        message: 'startDate must be on or before endDate',
      });
    }
    if (childDates.length > MAX_BLOCK_DAYS) {
      throw new BadRequestException({
        errorCode: 'BLOCK_TOO_LONG',
        message: `Block spans ${childDates.length} days; max is ${MAX_BLOCK_DAYS}.`,
      });
    }
    if (childDates.length + 1 > TRANSACT_WRITE_LIMIT) {
      throw new BadRequestException({
        errorCode: 'BLOCK_TOO_LONG',
        message:
          `Block spans ${childDates.length} days; child-row TransactWriteItems would emit ` +
          `${childDates.length + 1} ops (DDB hard cap = ${TRANSACT_WRITE_LIMIT}).`,
      });
    }

    // 2. AY range validation — block must fit inside the AY
    const ay = await this.academicYearsService.getAcademicYear(dto.schoolId, dto.academicYearId, context);
    if (dto.startDate < ay.startDate || dto.endDate > ay.endDate) {
      throw new BadRequestException({
        errorCode: 'BLOCK_OUTSIDE_AY_RANGE',
        message: `Block [${dto.startDate}..${dto.endDate}] is outside AY [${ay.startDate}..${ay.endDate}].`,
        details: { ayStartDate: ay.startDate, ayEndDate: ay.endDate },
      });
    }

    // 3. Sub-event date validation — each must fall within the block
    if (dto.subEvents?.length) {
      for (const se of dto.subEvents) {
        if (se.date < dto.startDate || se.date > dto.endDate) {
          throw new BadRequestException({
            errorCode: 'SUB_EVENT_OUTSIDE_BLOCK',
            message: `Sub-event '${se.name}' date ${se.date} is outside block range.`,
          });
        }
      }
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // #1723 — a retried year setup finds its block (same year, kind, name and dates) instead of refusing it.
    const same = await this.findSameBlock(client, dto, context);
    if (same) return { ...this.toResponse(same), alreadyExisted: true };

    // 4. Merge-mode preflight: query existing CalendarDate rows for the
    //    AY + school, then in-memory filter to the block's date range.
    const childDateSet = new Set(childDates);
    const existingRows = await this.dynamoDBClient.queryGSI<CalendarDate>(
      client,
      'GSI1',
      CalendarDateKeyBuilder.academicYearLookup(dto.academicYearId),
      'CALDATE#',
      'begins_with',
      'tenantId = :tenantId AND entityType = :entityType AND schoolId = :schoolId',
      { ':tenantId': context.tenantId, ':entityType': 'CALENDARDATE', ':schoolId': dto.schoolId },
      undefined,
      400,
    );
    const overlapping = existingRows.items.filter((r) => childDateSet.has(r.date));

    const { systemRowKeys, preservedDates } = partitionRowsBySource(overlapping);

    if (preservedDates.size > 0) {
      throw new ConflictException({
        errorCode: 'BLOCK_CONFLICTS_OPERATOR_DATES',
        message:
          `Block range overlaps ${preservedDates.size} operator-edited CalendarDate row(s). ` +
          'Operator overrides are preserved — either pick a different range, or first revert ' +
          'the conflicting dates via PATCH /calendar-dates/:date.',
        details: {
          conflictingDates: [...preservedDates].sort(),
          operatorTouchedCount: preservedDates.size,
        },
      });
    }

    const blockId = uuid();
    const now = new Date().toISOString();
    const childEventType = dto.childEventType;

    // 5. Build the block row
    const blockEntity = createCalendarBlockEntity(context.tenantId, dto.schoolId, {
      blockId,
      academicYearId: dto.academicYearId,
      blockName: dto.blockName,
      blockDescriptor: dto.blockDescriptor,
      startDate: dto.startDate,
      endDate: dto.endDate,
      childEventType,
      childDateCount: childDates.length,
      subEvents: dto.subEvents,
      description: dto.description,
      ...(validatedSource ? { source: validatedSource } : {}),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });

    // 6. Build the N child CalendarDate rows using the school's configured week (CF-02)
    const schoolDays = await resolveSchoolDayNames(
      this.dynamoDBClient,
      client,
      context.tenantId,
      dto.schoolId,
    );
    const childRows = buildChildRows(context, dto.schoolId, {
      blockId,
      academicYearId: dto.academicYearId,
      blockName: dto.blockName,
      blockDescriptor: dto.blockDescriptor,
      childEventType,
      source: validatedSource,
      subEvents: dto.subEvents,
    }, childDates, schoolDays, now);

    for (const old of overlapping.filter((r) => hasHiddenEvent(r.calendarEvents))) {
      const next = childRows.find((r) => r.date === old.date);
      if (next) next.calendarEvents = keepFamilyMarks(old.calendarEvents, next.calendarEvents, { renames: false });
    }

    // 7. Two-phase write (IAM-aware split — matches C3.8 generate-calendar
    //    merge-mode pattern):
    //
    //      Phase 1 — Delete SYSTEM rows via BatchWriteItem on the
    //        per-tenant ABAC client. ABAC role grants `dynamodb:DeleteItem`
    //        under `LeadingKeys = ${tenantId-tag}` (see
    //        `ecs-dynamodb.ts:220-242`).
    //
    //      Phase 2 — Atomic Put of the block row + N child rows via
    //        TransactWriteItems on the task-role-scoped raw client. Task
    //        role grants `dynamodb:PutItem` (`tenant-template-stack.ts:421-435`).
    //
    //    Atomicity tradeoff: the two phases are not bracketed by a single
    //    transaction (neither principal can do both DeleteItem AND
    //    TransactWriteItems). If Phase 1 succeeds and Phase 2 fails (e.g.
    //    a uuid collision on the block row), the operator is left with
    //    some SYSTEM rows deleted but no block. The merge-mode preflight
    //    on retry simply finds fewer SYSTEM rows to delete and proceeds
    //    cleanly — no data corruption. C3.8 has run this pattern in prod
    //    since 2026-05-17 without incident.
    //
    //    Closing the atomicity gap is a B0.1 follow-up that needs an IAM
    //    widening to put DeleteItem + TransactWriteItems on the same
    //    principal. Tracked in `docs/pilot-greenlight/c4-known-issues.md`.
    const tableName = this.dynamoDBClient.getTableName();

    // Phase 1: delete colliding SYSTEM rows
    if (systemRowKeys.length > 0) {
      const deleteRequests = systemRowKeys.map((entityKey) => ({
        DeleteRequest: { Key: { tenantId: context.tenantId, entityKey } },
      }));
      await this.dynamoDBClient.batchWriteItems(client, deleteRequests);
    }

    // Phase 2: atomic block + children put
    const transactItems = [
      {
        Put: {
          TableName: tableName,
          Item: blockEntity,
          // Defensive: block IDs are uuid()s so a real-world collision
          // is impossible, but the ConditionExpression turns a malicious
          // collision into a 409 rather than a silent overwrite.
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
      ...childRows.map((row) => ({
        Put: {
          TableName: tableName,
          Item: row,
          // No ConditionExpression on child Puts: Phase 1 already deleted
          // any system rows at these entityKeys, and the preflight 409'd
          // on operator-touched dates.
        },
      })),
    ];

    try {
      await this.dynamoDBClient.transactWrite(client, transactItems);
    } catch (err: any) {
      if (err?.name === 'TransactionCanceledException') {
        // Rare race: an operator wrote a new CalendarDate at one of
        // these entityKeys between Phase 1 and Phase 2. Surface the same
        // 409 the preflight would have, so the caller's retry path is
        // identical.
        throw new ConflictException({
          errorCode: 'BLOCK_CONFLICTS_OPERATOR_DATES',
          message:
            'A concurrent operator edit landed on a date in the block range ' +
            'between preflight and write. Retry the request.',
        });
      }
      throw err;
    }

    // 8. Audit emit — block.created (mode mirrors C3.8 audit shape so
    //    downstream consumers can filter on "what path created this")
    await this.auditedWrite.emit(context, {
      schoolId: dto.schoolId,
      targetEntity: 'CALENDAR_BLOCK',
      targetEntityId: blockId,
      action: 'create',
      severity: 'normal',
      changes: [
        { field: 'blockName', oldValue: null, newValue: dto.blockName },
        { field: 'blockDescriptor', oldValue: null, newValue: dto.blockDescriptor },
        { field: 'startDate', oldValue: null, newValue: dto.startDate },
        { field: 'endDate', oldValue: null, newValue: dto.endDate },
        { field: 'childDateCount', oldValue: null, newValue: childDates.length },
        { field: 'childEventType', oldValue: null, newValue: childEventType },
        { field: 'mode', oldValue: null, newValue: 'merge' },
        { field: 'systemRowsReplaced', oldValue: null, newValue: systemRowKeys.length },
        ...(dto.subEvents?.length
          ? [{ field: 'subEventCount', oldValue: null, newValue: dto.subEvents.length }]
          : []),
      ],
    });

    this.logger.log(
      `CalendarBlock created (merge): ${dto.blockName} (${blockId}) ` +
      `school=${dto.schoolId} range=[${dto.startDate}..${dto.endDate}] ` +
      `children=${childDates.length} systemRowsReplaced=${systemRowKeys.length}`,
    );

    return this.toResponse(blockEntity);
  }

  private async findSameBlock(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    dto: CreateCalendarBlockDto,
    context: RequestContext,
  ): Promise<CalendarBlock | undefined> {
    const name = (dto.blockName ?? '').trim().toLowerCase();
    let startKey: Record<string, unknown> | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.dynamoDBClient.queryGSI<CalendarBlock>(
        client, 'GSI1', CalendarBlockKeyBuilder.schoolScope(context.tenantId, dto.schoolId), 'CALBLOCK#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'CALENDARBLOCK' }, undefined, undefined, startKey,
      );
      const hit = result.items.find((b) => b.academicYearId === dto.academicYearId && b.childEventType === dto.childEventType
        && b.startDate === dto.startDate && b.endDate === dto.endDate && (b.blockName ?? '').trim().toLowerCase() === name);
      if (hit) return hit;
      if (!result.lastEvaluatedKey) return undefined;
      startKey = JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString());
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // GET — C4.3.b
  // ------------------------------------------------------------------

  async getBlock(
    schoolId: string,
    blockId: string,
    context: RequestContext,
  ): Promise<CalendarBlockResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const familyScope = await resolveViewerScopeFromDynamoDB(
      this.dynamoDBClient,
      client,
      schoolId,
      context,
    );
    const block = await this.dynamoDBClient.getItem<CalendarBlock>(
      client,
      context.tenantId,
      CalendarBlockKeyBuilder.calendarBlock(schoolId, blockId),
    );
    if (!block || (familyScope && isStaffOnlyBlockEventType(block.childEventType))) {
      throw new NotFoundException({
        errorCode: 'BLOCK_NOT_FOUND',
        message: `CalendarBlock ${blockId} not found in school ${schoolId}.`,
      });
    }
    return this.toResponse(block, familyScope);
  }

  // ------------------------------------------------------------------
  // LIST — C4.3.b
  // ------------------------------------------------------------------

  async listBlocks(
    filter: CalendarBlockFilterDto,
    context: RequestContext,
  ): Promise<{
    items: CalendarBlockListItemDto[];
    hasMore: boolean;
    cursor?: string;
  }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const familyScope = await resolveViewerScopeFromDynamoDB(
      this.dynamoDBClient,
      client,
      filter.schoolId,
      context,
    );

    const result = await this.dynamoDBClient.queryGSI<CalendarBlock>(
      client,
      'GSI1',
      CalendarBlockKeyBuilder.schoolScope(context.tenantId, filter.schoolId),
      'CALBLOCK#',
      'begins_with',
      'entityType = :entityType',
      { ':entityType': 'CALENDARBLOCK' },
      filter.cursor ? JSON.parse(filter.cursor) : undefined,
      filter.limit,
    );

    let items = result.items;

    if (familyScope) {
      items = items.filter((b) => !isStaffOnlyBlockEventType(b.childEventType));
    }

    // In-memory secondary filters — small N (typically <50 blocks/AY)
    if (filter.academicYearId) {
      items = items.filter((b) => b.academicYearId === filter.academicYearId);
    }
    if (filter.blockDescriptor) {
      items = items.filter((b) => b.blockDescriptor === filter.blockDescriptor);
    }
    if (filter.from || filter.to) {
      const from = filter.from ?? '0000-01-01';
      const to = filter.to ?? '9999-12-31';
      items = items.filter((b) => b.endDate >= from && b.startDate <= to);
    }

    return {
      items: items.map((b) => ({
        blockId: b.blockId,
        blockName: b.blockName,
        blockDescriptor: b.blockDescriptor,
        startDate: b.startDate,
        endDate: b.endDate,
        childEventType: b.childEventType as any,
        childDateCount: b.childDateCount,
        ...(b.source ? { source: b.source } : {}),
      })),
      hasMore: result.hasMore,
      cursor: result.lastEvaluatedKey ? JSON.stringify(result.lastEvaluatedKey) : undefined,
    };
  }

  // ------------------------------------------------------------------
  // PATCH — C4.4 (preserves per-day overrides)
  // ------------------------------------------------------------------

  async updateBlock(
    schoolId: string,
    blockId: string,
    dto: UpdateCalendarBlockDto,
    context: RequestContext,
  ): Promise<CalendarBlockResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const existing = await this.dynamoDBClient.getItem<CalendarBlock>(
      client,
      context.tenantId,
      CalendarBlockKeyBuilder.calendarBlock(schoolId, blockId),
    );
    if (!existing) {
      throw new NotFoundException({
        errorCode: 'BLOCK_NOT_FOUND',
        message: `CalendarBlock ${blockId} not found in school ${schoolId}.`,
      });
    }

    if (dto.expectedVersion !== undefined && (existing.version ?? 1) !== dto.expectedVersion) {
      throw new ConflictException({
        errorCode: 'BLOCK_VERSION_CONFLICT',
        message: 'This block was changed since you opened it. Reload it and make the change again.',
        details: { currentVersion: existing.version ?? 1 },
      });
    }

    if (
      (dto.startDate !== undefined && dto.startDate !== existing.startDate) ||
      (dto.endDate !== undefined && dto.endDate !== existing.endDate) ||
      (dto.childEventType !== undefined && dto.childEventType !== existing.childEventType)
    ) {
      return this.replaceBlock(client, existing, dto, context);
    }

    // sub-event date validation if provided
    if (dto.subEvents?.length) {
      for (const se of dto.subEvents) {
        if (se.date < existing.startDate || se.date > existing.endDate) {
          throw new BadRequestException({
            errorCode: 'SUB_EVENT_OUTSIDE_BLOCK',
            message: `Sub-event '${se.name}' date ${se.date} is outside block range.`,
          });
        }
      }
    }

    const now = new Date().toISOString();
    const updates: string[] = [];
    const values: Record<string, any> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
    };
    const names: Record<string, string> = { '#version': 'version' };
    const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];

    if (dto.blockName !== undefined && dto.blockName !== existing.blockName) {
      updates.push('blockName = :blockName');
      values[':blockName'] = dto.blockName;
      changes.push({ field: 'blockName', oldValue: existing.blockName, newValue: dto.blockName });
    }
    if (dto.blockDescriptor !== undefined && dto.blockDescriptor !== existing.blockDescriptor) {
      updates.push('blockDescriptor = :blockDescriptor');
      values[':blockDescriptor'] = dto.blockDescriptor;
      changes.push({
        field: 'blockDescriptor',
        oldValue: existing.blockDescriptor,
        newValue: dto.blockDescriptor,
      });
    }
    if (dto.description !== undefined && dto.description !== existing.description) {
      updates.push('description = :description');
      values[':description'] = dto.description;
      changes.push({
        field: 'description',
        oldValue: existing.description ?? null,
        newValue: dto.description,
      });
    }
    if (dto.subEvents !== undefined) {
      updates.push('subEvents = :subEvents');
      values[':subEvents'] = dto.subEvents;
      changes.push({
        field: 'subEventCount',
        oldValue: existing.subEvents?.length ?? 0,
        newValue: dto.subEvents.length,
      });
    }
    if (dto.source !== undefined) {
      const validatedSource = assertValidHolidaySeedProvenance(dto.source);
      updates.push('#source = :source');
      names['#source'] = 'source';
      values[':source'] = validatedSource;
      changes.push({
        field: 'source',
        oldValue: existing.source ?? null,
        newValue: validatedSource ?? null,
      });
    }

    if (updates.length === 0) {
      // Nothing changed materially — return existing as-is.
      return this.toResponse(existing);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');

    // C4.4 — by design we DON'T touch child CalendarDate rows here.
    // Operators may have hand-edited their `calendarEvents`,
    // `bellScheduleId`, `notes`, or even the denormalized
    // `blockName` / `subEventName` on individual children. Block-
    // level PATCH stays scoped to the parent row; downstream UI
    // refreshes from the parent for display purposes.
    const updated = await this.dynamoDBClient.updateItem<CalendarBlock>(
      client,
      context.tenantId,
      CalendarBlockKeyBuilder.calendarBlock(schoolId, blockId),
      `SET ${updates.join(', ')}`,
      values,
      undefined,
      names,
    );

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'CALENDAR_BLOCK',
      targetEntityId: blockId,
      action: 'update',
      severity: 'normal',
      changes,
    });

    this.logger.log(`CalendarBlock updated: ${blockId} (${changes.length} field changes)`);
    return this.toResponse(updated);
  }

  // ------------------------------------------------------------------
  // PATCH with new dates or event type — #1764: one transaction, never a gap
  // ------------------------------------------------------------------

  /**
   * Rewrites the block and its child CalendarDate rows in a single
   * TransactWriteItems. The block's own rows are replaceable; rows another
   * block or an operator wrote on a day the block newly takes still refuse.
   * Days the block gives up go back to plain generated days (Put, not Delete,
   * so the one transaction needs no extra IAM). A failure leaves the old
   * block and its rows as they were.
   */
  private async replaceBlock(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    existing: CalendarBlock,
    dto: UpdateCalendarBlockDto,
    context: RequestContext,
  ): Promise<CalendarBlockResponseDto> {
    const schoolId = existing.schoolId;
    const startDate = dto.startDate ?? existing.startDate;
    const endDate = dto.endDate ?? existing.endDate;
    const childEventType = dto.childEventType ?? existing.childEventType;
    const newDates = enumerateBlockDates(startDate, endDate);
    if (newDates.length === 0) {
      throw new BadRequestException({ errorCode: 'INVALID_DATE_RANGE', message: 'startDate must be on or before endDate' });
    }
    if (newDates.length > MAX_BLOCK_DAYS) {
      throw new BadRequestException({
        errorCode: 'BLOCK_TOO_LONG',
        message: `Block spans ${newDates.length} days; max is ${MAX_BLOCK_DAYS}.`,
      });
    }
    const ay = await this.academicYearsService.getAcademicYear(schoolId, existing.academicYearId, context);
    if (startDate < ay.startDate || endDate > ay.endDate) {
      throw new BadRequestException({
        errorCode: 'BLOCK_OUTSIDE_AY_RANGE',
        message: `Block [${startDate}..${endDate}] is outside AY [${ay.startDate}..${ay.endDate}].`,
        details: { ayStartDate: ay.startDate, ayEndDate: ay.endDate },
      });
    }
    const subEvents = dto.subEvents ?? existing.subEvents;
    for (const se of subEvents ?? []) {
      if (se.date < startDate || se.date > endDate) {
        throw new BadRequestException({
          errorCode: 'SUB_EVENT_OUTSIDE_BLOCK',
          message: `Sub-event '${se.name}' date ${se.date} is outside block range.`,
        });
      }
    }
    const source = dto.source !== undefined ? assertValidHolidaySeedProvenance(dto.source) : existing.source;

    const [rows, own] = await Promise.all([
      this.dynamoDBClient.queryGSI<CalendarDate>(
        client, 'GSI1', CalendarDateKeyBuilder.academicYearLookup(existing.academicYearId), 'CALDATE#', 'begins_with',
        'tenantId = :tenantId AND entityType = :entityType AND schoolId = :schoolId', { ':tenantId': context.tenantId, ':entityType': 'CALENDARDATE', ':schoolId': schoolId },
        undefined, 400,
      ),
      this.dynamoDBClient.queryGSI<CalendarDate>(
        client, 'GSI9', `BLOCK#${existing.blockId}`, 'DATE#', 'begins_with', undefined, undefined, undefined, 400,
      ),
    ]);
    const newSet = new Set(newDates);
    const ownDates = new Set(own.items.filter((cd) => cd.blockId === existing.blockId).map((cd) => cd.date));
    const { preservedDates } = partitionRowsBySource(rows.items.filter((r) => newSet.has(r.date) && !ownDates.has(r.date)));
    if (preservedDates.size > 0) {
      throw new ConflictException({
        errorCode: 'BLOCK_CONFLICTS_OPERATOR_DATES',
        message:
          `Block range overlaps ${preservedDates.size} operator-edited CalendarDate row(s). ` +
          'Pick a different range, or first revert the conflicting dates via PATCH /calendar-dates/:date.',
        details: { conflictingDates: [...preservedDates].sort(), operatorTouchedCount: preservedDates.size },
      });
    }

    const removed = own.items.filter((cd) => cd.blockId === existing.blockId && !newSet.has(cd.date));
    if (1 + newDates.length + removed.length > TRANSACT_WRITE_LIMIT) {
      throw new BadRequestException({
        errorCode: 'BLOCK_TOO_LONG',
        message: `This change rewrites ${1 + newDates.length + removed.length} rows in one step; the limit is ${TRANSACT_WRITE_LIMIT}. Make it in smaller steps.`,
      });
    }

    const now = new Date().toISOString();
    const blockName = dto.blockName ?? existing.blockName;
    const blockDescriptor = dto.blockDescriptor ?? existing.blockDescriptor;
    const version = (existing.version ?? 1) + 1;
    const blockEntity = createCalendarBlockEntity(context.tenantId, schoolId, {
      blockId: existing.blockId,
      academicYearId: existing.academicYearId,
      blockName,
      blockDescriptor,
      startDate,
      endDate,
      childEventType: childEventType as CalendarBlock['childEventType'],
      childDateCount: newDates.length,
      subEvents,
      description: dto.description ?? existing.description,
      ...(source ? { source } : {}),
      createdAt: existing.createdAt,
      createdBy: existing.createdBy,
      updatedAt: now,
      updatedBy: context.userId,
      version,
    });
    const schoolDays = await resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId);
    const childRows = buildChildRows(context, schoolId, {
      blockId: existing.blockId,
      academicYearId: existing.academicYearId,
      blockName,
      blockDescriptor,
      childEventType,
      source,
      subEvents,
    }, newDates, schoolDays, now);
    const ownRows = own.items.filter((cd) => cd.blockId === existing.blockId);
    const wholeBlockHidden = ownRows.length > 0 && ownRows.every((cd) => cd.calendarEvents
      .some((e) => e.eventType === existing.childEventType && hiddenFromFamilies(e)));
    for (const next of childRows) {
      const ownRow = ownRows.find((r) => r.date === next.date);
      const old = ownRow ?? rows.items.find((r) => r.date === next.date);
      // The block's own day may be renamed; another row it takes over may not.
      if (hasHiddenEvent(old?.calendarEvents)) next.calendarEvents = keepFamilyMarks(old!.calendarEvents, next.calendarEvents, { renames: !!ownRow });
      else if (wholeBlockHidden && !ownDates.has(next.date)) next.calendarEvents = next.calendarEvents.map((e) => ({ ...e, familiesSee: false }));
    }
    const table = this.dynamoDBClient.getTableName();
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Put: {
            TableName: table,
            Item: blockEntity,
            ConditionExpression: 'attribute_exists(entityKey) AND #version = :expected',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':expected': existing.version ?? 1 },
          },
        },
        ...childRows.map((Item) => ({ Put: { TableName: table, Item } })),
        ...removed.map((cd) => ({ Put: { TableName: table, Item: restoredCalendarDate(context.tenantId, schoolId, cd, schoolDays, now) } })),
      ]);
    } catch (err: any) {
      if (err?.name === 'TransactionCanceledException') {
        throw new ConflictException({
          errorCode: 'BLOCK_VERSION_CONFLICT',
          message: 'This block was changed at the same time. Reload it and make the change again; nothing was written.',
        });
      }
      throw err;
    }

    if (removed.length > 0) await this.resyncExamWindows(schoolId, existing.academicYearId, existing.startDate, existing.endDate, context, existing.blockId);

    const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
    if (startDate !== existing.startDate) changes.push({ field: 'startDate', oldValue: existing.startDate, newValue: startDate });
    if (endDate !== existing.endDate) changes.push({ field: 'endDate', oldValue: existing.endDate, newValue: endDate });
    if (childEventType !== existing.childEventType) changes.push({ field: 'childEventType', oldValue: existing.childEventType, newValue: childEventType });
    if (blockName !== existing.blockName) changes.push({ field: 'blockName', oldValue: existing.blockName, newValue: blockName });
    changes.push({ field: 'childDateCount', oldValue: existing.childDateCount ?? null, newValue: newDates.length });
    await this.auditedWrite.emit(context, {
      schoolId, targetEntity: 'CALENDAR_BLOCK', targetEntityId: existing.blockId, action: 'update', severity: 'normal', changes,
    });
    this.logger.log(`CalendarBlock replaced: ${existing.blockId} [${startDate}..${endDate}] ${childEventType}; ${removed.length} days given up`);
    return this.toResponse(blockEntity);
  }

  /** A restored day inside a term's exam dates gets its exam_window back (best effort). */
  private async resyncExamWindows(
    schoolId: string, academicYearId: string, from: string, to: string, context: RequestContext, blockId: string,
  ): Promise<void> {
    try {
      const terms = await this.academicYearsService.listGradingPeriods(schoolId, academicYearId, context);
      for (const term of terms.items ?? []) {
        if (!term.examStartDate || !term.examEndDate) continue;
        if (term.examEndDate < from || term.examStartDate > to) continue;
        await this.academicYearsService.resyncTermExamWindow(
          schoolId,
          academicYearId,
          { termId: term.termId, name: term.name, examStartDate: term.examStartDate, examEndDate: term.examEndDate },
          context,
        );
      }
    } catch (err) {
      this.logger.warn(`Exam-window re-sync for block ${blockId} failed: ${(err as Error).message}`);
    }
  }

  // ------------------------------------------------------------------
  // DELETE — C4.3.c: child dates (found via GSI9) go back to plain generated days
  // ------------------------------------------------------------------

  async deleteBlock(
    schoolId: string,
    blockId: string,
    context: RequestContext,
  ): Promise<{ deletedChildren: number }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const block = await this.dynamoDBClient.getItem<CalendarBlock>(
      client,
      context.tenantId,
      CalendarBlockKeyBuilder.calendarBlock(schoolId, blockId),
    );
    if (!block) {
      throw new NotFoundException({
        errorCode: 'BLOCK_NOT_FOUND',
        message: `CalendarBlock ${blockId} not found in school ${schoolId}.`,
      });
    }

    // Pull child CalendarDate rows via GSI9 (BLOCK#{blockId} → DATE#{date}).
    const children = await this.dynamoDBClient.queryGSI<CalendarDate>(
      client,
      'GSI9',
      `BLOCK#${blockId}`,
      'DATE#',
      'begins_with',
      undefined,
      undefined,
      undefined,
      400, // upper bound; MAX_BLOCK_DAYS is 90, this is defensive
    );

    // Put every child date back as the generated day of the school's week,
    // then remove the block row. BatchWriteItems hard-cap = 25.
    const schoolDays = await resolveSchoolDayNames(this.dynamoDBClient, client, context.tenantId, schoolId);
    const now = new Date().toISOString();
    const restored = children.items
      .filter((cd) => cd.blockId === blockId)
      .map((cd) => restoredCalendarDate(context.tenantId, schoolId, cd, schoolDays, now));
    const writeRequests = [
      ...restored.map((Item) => ({ PutRequest: { Item } })),
      {
        DeleteRequest: {
          Key: {
            tenantId: context.tenantId,
            entityKey: CalendarBlockKeyBuilder.calendarBlock(schoolId, blockId),
          },
        },
      },
    ];

    for (let i = 0; i < writeRequests.length; i += BATCH_WRITE_LIMIT) {
      await this.dynamoDBClient.batchWriteItems(
        client,
        writeRequests.slice(i, i + BATCH_WRITE_LIMIT),
      );
    }

    await this.resyncExamWindows(schoolId, block.academicYearId, block.startDate, block.endDate, context, blockId);

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'CALENDAR_BLOCK',
      targetEntityId: blockId,
      action: 'delete',
      severity: 'high',
      changes: [
        { field: 'blockName', oldValue: block.blockName, newValue: null },
        { field: 'blockDescriptor', oldValue: block.blockDescriptor, newValue: null },
        { field: 'startDate', oldValue: block.startDate, newValue: null },
        { field: 'endDate', oldValue: block.endDate, newValue: null },
        { field: 'restoredDates', oldValue: null, newValue: restored.length },
      ],
    });

    this.logger.log(
      `CalendarBlock deleted: ${blockId}; restored ${restored.length} dates.`,
    );

    return { deletedChildren: restored.length };
  }

  // ------------------------------------------------------------------
  // Response shaping
  // ------------------------------------------------------------------

  private toResponse(
    b: CalendarBlock,
    familyScope: FamilyViewerScope | null = null,
  ): CalendarBlockResponseDto {
    return {
      blockId: b.blockId,
      schoolId: b.schoolId,
      tenantId: b.tenantId,
      academicYearId: b.academicYearId,
      blockName: b.blockName,
      blockDescriptor: b.blockDescriptor,
      startDate: b.startDate,
      endDate: b.endDate,
      childEventType: b.childEventType as any,
      childDateCount:
        b.childDateCount ?? computeChildDateCount(b.startDate, b.endDate),
      version: b.version ?? 1,
      subEvents: b.subEvents,
      description: familyScope ? undefined : b.description,
      ...(b.source ? { source: b.source } : {}),
      createdAt: b.createdAt,
      createdBy: b.createdBy,
      updatedAt: b.updatedAt,
      updatedBy: b.updatedBy,
    };
  }
}

/**
 * The row a date had before a block replaced it: the generator's plain day of
 * the school's week, written as SYSTEM so a later merge-mode regenerate may
 * rewrite it. Keeps the row's year, calendar and Ed-Fi day of week.
 */
export function restoredCalendarDate(
  tenantId: string,
  schoolId: string,
  child: CalendarDate,
  schoolDays: DayOfWeek[],
  now: string,
): CalendarDate {
  const weekend = isWeekend(child.date, schoolDays);
  return createCalendarDateEntity(tenantId, schoolId, {
    date: child.date,
    academicYearId: child.academicYearId,
    ...(child.calendarId ? { calendarId: child.calendarId } : {}),
    calendarEvents: [
      weekend
        ? { eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }
        : { eventType: 'instructional_day', isAllDay: true },
    ],
    isInstructionalDay: !weekend,
    isHoliday: false,
    isWeekend: weekend,
    dayOfWeek: getDayOfWeek(child.date),
    createdAt: now,
    createdBy: 'SYSTEM',
    updatedAt: now,
    updatedBy: 'SYSTEM',
    version: 1,
  });
}
