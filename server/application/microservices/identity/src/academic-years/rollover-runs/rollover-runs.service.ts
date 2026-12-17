/**
 * Year rollover runs (#1944): the combined plan (ROLL-1), the resumable run
 * record (ROLL-2) and the undo window (ROLL-4).
 *
 * The identity service runs the steps it owns (the year with its terms, week
 * and bell schedules; the seed holidays) and records every other step's outcome
 * as the Start screen reports it, so a run interrupted anywhere shows what was
 * and was not written and a resume does only what is missing. The undo reverses
 * only rows this run created that nobody has touched since, and refuses once
 * promotion or dues ran, or the new year holds attendance or marks.
 *
 * Behind the identity runtime flag `acadYearRollover` (off: every route 404s).
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DeleteCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlag } from '@app/common-utils';
import {
  resolveHolidaySeed,
  type CalendarBlockDescriptor,
  type CreateCalendarBlockDto,
  type HolidaySeed,
  type RolloverAcademicYearResponseDto,
} from '@aibrains/shared-types';
import { AcademicYearsService, rolloverSessionId } from '../academic-years.service';
import { CalendarBlockService } from '../../calendar-blocks/calendar-block.service';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../../common/services/audited-write.service';
import { AcademicsTermUsageReaderService } from '../../common/services/academics-term-usage-reader.service';
import { queryEveryPage } from '../../common/services/query-pages';
import {
  AcademicYear,
  EntityKeyBuilder,
  GradingPeriod,
  RequestContext,
} from '../../common/entities';
import { BellSchedule, BellScheduleKeyBuilder } from '../../common/entities/bell-schedule.entity';
import { CalendarBlock, CalendarBlockKeyBuilder } from '../../common/entities/calendar-block.entity';
import { CalendarDate, CalendarDateKeyBuilder } from '../../common/entities/calendar-date.entity';
import {
  CLIENT_UNDONE_STEPS,
  NOT_UNDOABLE_STEPS,
  REPORTED_STEPS,
  ROLLOVER_STEPS,
  RolloverOpenPointer,
  RolloverPreexisting,
  RolloverRun,
  RolloverRunKeys,
  RolloverStep,
  RolloverStepState,
  ReportedStep,
  SERVER_STEPS,
  STEP_OWNER,
  ServerStep,
  deriveRunStatus,
  initialSteps,
  newRunId,
} from './rollover-run.entity';
import type { ReportRolloverStepDto, StartRolloverRunDto } from './rollover-run.dto';

/** How long after the run started the undo stays open (plan doc §6.1, agent default). */
export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** A run executor holds the run for this long; a crashed one is taken over after it. */
export const LEASE_MS = 60 * 1000;
/** Stop starting new work past this, so a step never runs into the 29 s API Gateway limit. */
export const STEP_BUDGET_MS = 18 * 1000;
/** Rows read per check before the undo refuses as "could not confirm". */
const MAX_ROWS = 2000;

export interface RolloverUndoRefusal {
  code: string;
  message: string;
  ids?: string[];
}

export interface RolloverPlanResponse {
  sourceYearId: string;
  year: RolloverAcademicYearResponseDto;
  holidays: {
    requested: boolean;
    seedFound: boolean;
    appliedFallback?: string;
    seedId?: string;
    seedStatus?: string;
    inYear: number;
    alreadyInYear: number;
    toCreate: number;
  };
  openRun: { runId: string; status: string } | null;
  steps: Array<{
    step: RolloverStep;
    owner: 'identity' | 'academics' | 'finance';
    undoable: boolean;
    runBy: 'server' | 'client';
    preview: string | null;
  }>;
}

/** A seed holiday as the Start screen writes it (same mapping as the frontend's `seedHolidays`). */
export interface SeedHolidayBody {
  name: string;
  startDate: string;
  endDate: string;
  descriptor: CalendarBlockDescriptor;
  eventType: 'holiday' | 'break';
}

export function seedHolidayBodies(seed: HolidaySeed, startDate: string, endDate: string): SeedHolidayBody[] {
  const descriptorOf = (category: string): CalendarBlockDescriptor =>
    category === 'religious' ? 'religious_festival' : category === 'national' ? 'national_observance' : 'other';
  const bodies: SeedHolidayBody[] = [
    ...seed.singleDay.map((d) => ({
      name: d.name, startDate: d.date, endDate: d.date, descriptor: descriptorOf(d.category), eventType: 'holiday' as const,
    })),
    ...seed.blocks.map((b) => ({
      name: b.name,
      startDate: b.startDate,
      endDate: b.endDate,
      descriptor: b.category === 'school_specific' ? ('school_vacation' as const) : descriptorOf(b.category),
      eventType: 'break' as const,
    })),
  ];
  return bodies
    .filter((b) => b.startDate >= startDate && b.endDate <= endDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.name.localeCompare(b.name));
}

function sameBlock(block: CalendarBlock, body: SeedHolidayBody): boolean {
  return block.startDate === body.startDate && block.endDate === body.endDate
    && block.childEventType === body.eventType
    && (block.blockName ?? '').trim().toLowerCase() === body.name.trim().toLowerCase();
}

function bsYearOf(bs: string | undefined): number | undefined {
  const m = bs ? /^(\d{4})/.exec(bs) : null;
  return m ? Number(m[1]) : undefined;
}

function errorOf(err: unknown): { code: string; message: string } {
  const e = err as { name?: string; message?: string; response?: { errorCode?: string; code?: string; message?: string } };
  const code = e?.response?.errorCode ?? e?.response?.code ?? e?.name ?? 'ERROR';
  const message = typeof e?.response?.message === 'string' ? e.response.message : e?.message ?? 'Unknown error';
  return { code: String(code).slice(0, 80), message: String(message).slice(0, 500) };
}

function datesBetween(start: string, end: string): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);
  for (; d <= last; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

@Injectable()
export class RolloverRunsService {
  private readonly logger = new Logger(RolloverRunsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
    private readonly academicYears: AcademicYearsService,
    private readonly calendarBlocks: CalendarBlockService,
    @Optional() private readonly termUsage?: AcademicsTermUsageReaderService,
    @Optional() private readonly clock: { now(): number } = { now: () => Date.now() },
  ) {}

  async assertEnabled(context: RequestContext): Promise<void> {
    if ((await academicFlag('acadYearRollover', context.tenantId)) !== 'enforce') {
      throw new NotFoundException({ code: 'ROLLOVER_RUNS_OFF', errorCode: 'ROLLOVER_RUNS_OFF', message: 'Not found' });
    }
  }

  // ------------------------------------------------------------------
  // ROLL-1 — one read-only plan
  // ------------------------------------------------------------------

  async plan(
    schoolId: string,
    sourceYearId: string,
    query: { archetype?: string; region?: string },
    context: RequestContext,
  ): Promise<RolloverPlanResponse> {
    await this.assertEnabled(context);
    const year = await this.academicYears.rolloverAcademicYear(schoolId, sourceYearId, { dryRun: true }, context);
    const client = await this.client(context);

    const requested = !!query.archetype;
    const holidays: RolloverPlanResponse['holidays'] = {
      requested, seedFound: false, inYear: 0, alreadyInYear: 0, toCreate: 0,
    };
    const bsYear = bsYearOf(year.targetYear.startDateBS);
    if (requested && bsYear) {
      const resolved = resolveHolidaySeed(query.archetype, query.region ?? null, bsYear);
      holidays.appliedFallback = resolved.appliedFallback;
      if (resolved.seed) {
        holidays.seedFound = true;
        holidays.seedId = resolved.seed.source.seedId;
        holidays.seedStatus = resolved.seed.source.status;
        const bodies = seedHolidayBodies(resolved.seed, year.targetYear.startDate, year.targetYear.endDate);
        const existing = year.targetYear.yearId && year.alreadyExists
          ? await this.yearBlocks(client, context, schoolId, year.targetYear.yearId)
          : [];
        holidays.inYear = bodies.length;
        holidays.alreadyInYear = bodies.filter((b) => existing.some((x) => sameBlock(x, b))).length;
        holidays.toCreate = holidays.inYear - holidays.alreadyInYear;
      }
    }

    const pointer = await this.dynamoDBClient.getItem<RolloverOpenPointer>(
      client, context.tenantId, RolloverRunKeys.open(schoolId, sourceYearId), true,
    );
    let openRun: RolloverPlanResponse['openRun'] = null;
    if (pointer) {
      const run = await this.readRun(client, context, schoolId, sourceYearId, pointer.runId);
      openRun = run ? { runId: run.runId, status: run.status } : null;
    }

    const preview: Record<RolloverStep, string | null> = {
      year: null,
      holidays: null,
      sections: null,
      fees: `POST /finance/schools/${schoolId}/fee-structures?action=copy-year (dryRun: true)`,
      promotion: `POST /academics/schools/${schoolId}/academic-years/${sourceYearId}/promote-from?targetAyId=…&gradeLevel=…`,
      dues: null,
    };
    return {
      sourceYearId,
      year,
      holidays,
      openRun,
      steps: ROLLOVER_STEPS.map((step) => ({
        step,
        owner: STEP_OWNER[step],
        undoable: !NOT_UNDOABLE_STEPS.includes(step),
        runBy: (SERVER_STEPS as readonly string[]).includes(step) ? 'server' : 'client',
        preview: preview[step],
      })),
    };
  }

  // ------------------------------------------------------------------
  // ROLL-2 — start, resume, read, report
  // ------------------------------------------------------------------

  async start(
    schoolId: string,
    sourceYearId: string,
    dto: StartRolloverRunDto,
    context: RequestContext,
  ): Promise<RolloverRun> {
    await this.assertEnabled(context);
    const client = await this.client(context);

    // Read what is already there before anything is written, so the undo never removes it.
    const dry = await this.academicYears.rolloverAcademicYear(schoolId, sourceYearId, {
      dryRun: true,
      ...(dto.name ? { name: dto.name } : {}),
      ...(dto.shortName ? { shortName: dto.shortName } : {}),
      ...(dto.calendarSystem ? { calendarSystem: dto.calendarSystem } : {}),
      ...(dto.copyBellSchedules !== undefined ? { copyBellSchedules: dto.copyBellSchedules } : {}),
    }, context);
    const existingYearId = dry.alreadyExists ? dry.targetYear.yearId : undefined;
    const preexisting: RolloverPreexisting = {
      yearExisted: dry.alreadyExists,
      termIds: dry.terms.filter((t) => t.action === 'already_exists' && t.termId).map((t) => t.termId as string),
      bellScheduleIds: dry.bellSchedules
        .filter((b) => b.action !== 'create' && b.bellScheduleId)
        .map((b) => b.bellScheduleId as string),
      blockIds: existingYearId
        ? (await this.yearBlocks(client, context, schoolId, existingYearId)).map((b) => b.blockId)
        : [],
    };

    const nowMs = this.clock.now();
    const now = new Date(nowMs).toISOString();
    const runId = newRunId(new Date(nowMs), randomBytes(4).toString('hex'));
    const steps = initialSteps(!!dto.holidays?.archetype);
    const run: RolloverRun = {
      tenantId: context.tenantId,
      entityKey: RolloverRunKeys.run(schoolId, sourceYearId, runId),
      entityType: 'ROLLOVER_RUN',
      runId,
      schoolId,
      sourceYearId,
      ...(existingYearId ? { targetYearId: existingYearId } : {}),
      status: 'running',
      options: {
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.shortName ? { shortName: dto.shortName } : {}),
        ...(dto.calendarSystem ? { calendarSystem: dto.calendarSystem } : {}),
        ...(dto.copyBellSchedules !== undefined ? { copyBellSchedules: dto.copyBellSchedules } : {}),
        ...(dto.holidays?.archetype ? { holidays: { archetype: dto.holidays.archetype, ...(dto.holidays.region ? { region: dto.holidays.region } : {}) } } : {}),
      },
      entryPausedConfirmed: true,
      ...(dto.snapshotRef ? { snapshotRef: dto.snapshotRef } : {}),
      steps,
      preexisting,
      created: { termIds: [], bellScheduleIds: [], blockIds: [] },
      undoUntil: new Date(nowMs + UNDO_WINDOW_MS).toISOString(),
      leaseUntil: new Date(nowMs + LEASE_MS).toISOString(),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    const pointer: RolloverOpenPointer = {
      tenantId: context.tenantId,
      entityKey: RolloverRunKeys.open(schoolId, sourceYearId),
      entityType: 'ROLLOVER_RUN_OPEN',
      schoolId,
      sourceYearId,
      runId,
      createdAt: now,
    };

    try {
      await this.dynamoDBClient.transactWrite(client, [
        { Put: { TableName: this.dynamoDBClient.getTableName(), Item: pointer, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Put: { TableName: this.dynamoDBClient.getTableName(), Item: run, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ]);
    } catch (err) {
      if ((err as { name?: string })?.name === 'TransactionCanceledException') {
        const open = await this.dynamoDBClient.getItem<RolloverOpenPointer>(client, context.tenantId, pointer.entityKey, true);
        throw new ConflictException({
          code: 'ROLLOVER_RUN_OPEN',
          errorCode: 'ROLLOVER_RUN_OPEN',
          message: 'This year already has a rollover run. Resume it or undo it first.',
          ...(open ? { details: { runId: open.runId } } : {}),
        });
      }
      throw err;
    }

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'ROLLOVER_RUN',
      targetEntityId: runId,
      action: 'create',
      changes: [
        { field: 'sourceYearId', oldValue: null, newValue: sourceYearId },
        { field: 'snapshotRef', oldValue: null, newValue: dto.snapshotRef ?? null },
        { field: 'entryPausedConfirmed', oldValue: null, newValue: true },
      ],
    });

    return this.execute(client, context, run, nowMs);
  }

  async resume(schoolId: string, sourceYearId: string, runId: string, context: RequestContext): Promise<RolloverRun> {
    await this.assertEnabled(context);
    const client = await this.client(context);
    const run = await this.mustReadRun(client, context, schoolId, sourceYearId, runId);
    if (run.status === 'undone') {
      throw new ConflictException({ code: 'ROLLOVER_RUN_UNDONE', errorCode: 'ROLLOVER_RUN_UNDONE', message: 'This run was undone. Start a new one.' });
    }
    const startedMs = this.clock.now();
    const leased = await this.takeLease(client, context, run, startedMs);
    return this.execute(client, context, leased, startedMs);
  }

  async list(schoolId: string, sourceYearId: string, context: RequestContext): Promise<{ items: RolloverRun[] }> {
    await this.assertEnabled(context);
    const client = await this.client(context);
    const items = await queryEveryPage<RolloverRun>(
      this.dynamoDBClient, client, context.tenantId, RolloverRunKeys.runsPrefix(schoolId, sourceYearId),
      'entityType = :entityType', { ':entityType': 'ROLLOVER_RUN' }, 100,
    );
    return { items: items.sort((a, b) => b.runId.localeCompare(a.runId)) };
  }

  async get(schoolId: string, sourceYearId: string, runId: string, context: RequestContext): Promise<RolloverRun> {
    await this.assertEnabled(context);
    const client = await this.client(context);
    return this.mustReadRun(client, context, schoolId, sourceYearId, runId);
  }

  async reportStep(
    schoolId: string,
    sourceYearId: string,
    runId: string,
    step: ReportedStep,
    dto: ReportRolloverStepDto,
    context: RequestContext,
  ): Promise<RolloverRun> {
    await this.assertEnabled(context);
    const client = await this.client(context);
    const run = await this.mustReadRun(client, context, schoolId, sourceYearId, runId);
    if (run.status === 'undone') {
      throw new ConflictException({ code: 'ROLLOVER_RUN_UNDONE', errorCode: 'ROLLOVER_RUN_UNDONE', message: 'This run was undone.' });
    }
    if (run.steps.year.status !== 'done' || !run.targetYearId) {
      throw new ConflictException({
        code: 'ROLLOVER_YEAR_NOT_READY',
        errorCode: 'ROLLOVER_YEAR_NOT_READY',
        message: 'The new year is not made yet. Resume the run first.',
      });
    }
    const current = run.steps[step];
    if (dto.status === 'undone') {
      if (!CLIENT_UNDONE_STEPS.includes(step)) {
        throw new BadRequestException({ code: 'ROLLOVER_STEP_NOT_UNDOABLE', errorCode: 'ROLLOVER_STEP_NOT_UNDOABLE', message: `The ${step} step cannot be undone.` });
      }
      if (current.status !== 'done' && current.status !== 'failed') {
        throw new ConflictException({ code: 'ROLLOVER_STEP_NOT_WRITTEN', errorCode: 'ROLLOVER_STEP_NOT_WRITTEN', message: `The ${step} step has nothing to undo.` });
      }
    } else if (NOT_UNDOABLE_STEPS.includes(step) && current.status === 'done') {
      throw new ConflictException({ code: 'ROLLOVER_STEP_FINAL', errorCode: 'ROLLOVER_STEP_FINAL', message: `The ${step} step is already done and is final.` });
    }

    const nowIso = new Date(this.clock.now()).toISOString();
    const next: RolloverStepState = {
      status: dto.status,
      ...(current.startedAt ? { startedAt: current.startedAt } : { startedAt: nowIso }),
      finishedAt: nowIso,
      ...(dto.counts ? { counts: dto.counts } : {}),
      ...(dto.created ? { created: dto.created } : current.created ? { created: current.created } : {}),
      ...(dto.note ? { note: dto.note } : {}),
      updatedBy: context.userId,
    };
    const steps = { ...run.steps, [step]: next };
    const saved = await this.save(client, context, run, {
      steps,
      status: deriveRunStatus(steps, false),
    });
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'ROLLOVER_RUN',
      targetEntityId: runId,
      action: 'update',
      changes: [{ field: `steps.${step}.status`, oldValue: current.status, newValue: dto.status }],
    });
    return saved;
  }

  // ------------------------------------------------------------------
  // ROLL-4 — undo
  // ------------------------------------------------------------------

  async undo(schoolId: string, sourceYearId: string, runId: string, context: RequestContext): Promise<RolloverRun> {
    await this.assertEnabled(context);
    const client = await this.client(context);
    const found = await this.mustReadRun(client, context, schoolId, sourceYearId, runId);
    if (found.status === 'undone') return found;
    const nowMs = this.clock.now();
    if (nowMs > Date.parse(found.undoUntil)) {
      throw new ConflictException({
        code: 'ROLLOVER_UNDO_WINDOW_CLOSED',
        errorCode: 'ROLLOVER_UNDO_WINDOW_CLOSED',
        message: `The undo window closed at ${found.undoUntil}.`,
      });
    }
    const run = await this.takeLease(client, context, found, nowMs);
    try {
      const refusals = await this.undoRefusals(client, context, run, nowMs);
      if (refusals.length > 0) {
        throw new ConflictException({
          code: 'ROLLOVER_UNDO_REFUSED',
          errorCode: 'ROLLOVER_UNDO_REFUSED',
          message: 'This run cannot be undone.',
          details: { refusals },
        });
      }
      await this.reverse(client, context, run);
    } catch (err) {
      await this.save(client, context, run, { leaseUntil: undefined }).catch(() => undefined);
      throw err;
    }

    const nowIso = new Date(this.clock.now()).toISOString();
    const steps = { ...run.steps };
    for (const s of SERVER_STEPS) {
      if (steps[s].status === 'done' || steps[s].status === 'failed' || steps[s].status === 'running') {
        steps[s] = { ...steps[s], status: 'undone', finishedAt: nowIso };
      }
    }
    const table = this.dynamoDBClient.getTableName();
    const undone: RolloverRun = {
      ...run,
      steps,
      status: 'undone',
      undoneAt: nowIso,
      undoneBy: context.userId,
      updatedAt: nowIso,
      updatedBy: context.userId,
      version: run.version + 1,
    };
    delete undone.leaseUntil;
    await this.dynamoDBClient.transactWrite(client, [
      { Put: { TableName: table, Item: undone, ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': run.version } } },
      { Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: RolloverRunKeys.open(schoolId, sourceYearId) }, ConditionExpression: 'runId = :r', ExpressionAttributeValues: { ':r': runId } } },
    ]);
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'ROLLOVER_RUN',
      targetEntityId: runId,
      action: 'status_change',
      changes: [{ field: 'status', oldValue: run.status, newValue: 'undone' }],
      severity: 'high',
    });
    return undone;
  }

  /** Every reason the run cannot be undone now; empty when it can. */
  async undoRefusals(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    run: RolloverRun,
    nowMs: number,
  ): Promise<RolloverUndoRefusal[]> {
    const refusals: RolloverUndoRefusal[] = [];
    for (const step of REPORTED_STEPS) {
      const status = run.steps[step].status;
      if (NOT_UNDOABLE_STEPS.includes(step)) {
        if (status !== 'pending' && status !== 'skipped') {
          refusals.push({ code: step === 'promotion' ? 'PROMOTION_RAN' : 'DUES_RAN', message: `The ${step} step ran (${status}); it cannot be reversed.` });
        }
      } else if (status === 'done' || status === 'failed') {
        refusals.push({ code: 'STEP_NOT_UNDONE', message: `Undo the ${step} step first, then report it as undone.`, ids: [step] });
      }
    }
    const targetYearId = run.targetYearId;
    if (!targetYearId) return refusals;
    const schoolId = run.schoolId;
    const deleteYear = !run.preexisting.yearExisted && run.created.yearId === targetYearId;

    if (deleteYear) {
      const year = await this.dynamoDBClient.getItem<AcademicYear>(
        client, context.tenantId, EntityKeyBuilder.academicYear(schoolId, targetYearId), true,
      );
      if (year) {
        if (year.isCurrent) refusals.push({ code: 'YEAR_IS_CURRENT', message: 'The new year is the current year.' });
        if (year.status !== 'planning') refusals.push({ code: 'YEAR_STATUS_CHANGED', message: `The new year is ${year.status}.` });
        if ((year.version ?? 1) !== 1) refusals.push({ code: 'YEAR_EDITED', message: 'The new year was edited after the run.' });
      }
    }

    type YearRow = Omit<GradingPeriod, 'entityType'> & { entityType: string; holidayId?: string; deletedAt?: string };
    const yearRows = await queryEveryPage<YearRow>(
      this.dynamoDBClient, client, context.tenantId, `SCHOOL#${schoolId}#YEAR#${targetYearId}#`,
      undefined, undefined, 500, true,
    );
    const terms = yearRows.filter((r) => r.entityType === 'TERM' && r.isActive !== false && !r.deletedAt);
    const createdTerms = new Set(run.created.termIds);
    const edited = terms.filter((t) => createdTerms.has(t.termId) && (t.version ?? 1) !== 1).map((t) => t.termId);
    if (edited.length) refusals.push({ code: 'TERM_EDITED', message: 'A term the run made was edited.', ids: edited });
    if (deleteYear) {
      const added = terms.filter((t) => !createdTerms.has(t.termId)).map((t) => t.termId);
      if (added.length) refusals.push({ code: 'TERM_ADDED', message: 'The school added a term to the new year.', ids: added });
      const holidays = yearRows.filter((r) => r.entityType === 'HOLIDAY' && !r.deletedAt);
      if (holidays.length) refusals.push({ code: 'HOLIDAY_ADDED', message: 'The new year has holiday rows.', ids: holidays.map((h) => h.holidayId ?? '') });
    }

    if (this.termUsage) {
      for (const t of terms.filter((x) => createdTerms.has(x.termId))) {
        const usage = await this.termUsage.termUsage(context.tenantId, schoolId, t.termId);
        if (usage.exams || usage.grades) refusals.push({ code: 'TERM_HAS_MARKS', message: 'A new term has exams or marks.', ids: [t.termId] });
        else if (!usage.verified) refusals.push({ code: 'TERM_USAGE_UNCONFIRMED', message: 'Could not confirm a new term has no marks.', ids: [t.termId] });
      }
    } else {
      refusals.push({ code: 'USAGE_READER_MISSING', message: 'Marks cannot be checked here.' });
    }

    for (const id of run.created.bellScheduleIds) {
      const bell = await this.dynamoDBClient.getItem<BellSchedule>(client, context.tenantId, BellScheduleKeyBuilder.bellSchedule(schoolId, id), true);
      if (bell && (bell.version ?? 1) !== 1) refusals.push({ code: 'BELL_SCHEDULE_EDITED', message: 'A bell schedule the run made was edited.', ids: [id] });
    }

    const blocks = await this.yearBlocks(client, context, schoolId, targetYearId);
    const createdBlocks = new Set(run.created.blockIds);
    const editedBlocks = blocks.filter((b) => createdBlocks.has(b.blockId) && (b.version ?? 1) !== 1).map((b) => b.blockId);
    if (editedBlocks.length) refusals.push({ code: 'HOLIDAY_EDITED', message: 'A holiday the run added was edited.', ids: editedBlocks });
    if (deleteYear) {
      const added = blocks.filter((b) => !createdBlocks.has(b.blockId)).map((b) => b.blockId);
      if (added.length) refusals.push({ code: 'HOLIDAY_ADDED', message: 'The school added holidays or events to the new year.', ids: added });
      const days = await this.yearCalendarDates(client, context, schoolId, targetYearId);
      if (days === null) {
        refusals.push({ code: 'CALENDAR_UNCONFIRMED', message: 'Too many calendar days to check.' });
      } else {
        const touched = days.filter((d) => !(d.blockId && createdBlocks.has(d.blockId)) && (d.createdBy !== 'SYSTEM' || d.updatedBy !== 'SYSTEM'));
        if (touched.length) refusals.push({ code: 'CALENDAR_EDITED', message: 'Days of the new year were edited.', ids: touched.map((d) => d.date).slice(0, 20) });
      }
    }

    if (this.termUsage) {
      const year = await this.dynamoDBClient.getItem<AcademicYear>(
        client, context.tenantId, EntityKeyBuilder.academicYear(schoolId, targetYearId), true,
      );
      if (year) {
        const tomorrow = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const end = year.endDate < tomorrow ? year.endDate : tomorrow;
        if (year.startDate <= end) {
          const first = await this.termUsage.firstAttendanceDate(context.tenantId, schoolId, datesBetween(year.startDate, end));
          if (first) refusals.push({ code: 'ATTENDANCE_RECORDED', message: `Attendance was taken in the new year (${first}).` });
        }
      }
    }
    return refusals;
  }

  /** Remove exactly what the run made, each row only while it is still unedited (version 1). */
  private async reverse(client: DynamoDBDocumentClient, context: RequestContext, run: RolloverRun): Promise<void> {
    const targetYearId = run.targetYearId;
    if (!targetYearId) return;
    const schoolId = run.schoolId;
    const deleteYear = !run.preexisting.yearExisted && run.created.yearId === targetYearId;
    const unedited = { cond: 'attribute_exists(entityKey) AND #v = :one', names: { '#v': 'version' }, values: { ':one': 1 } };

    for (const blockId of run.created.blockIds) {
      if (deleteYear) {
        await this.deleteRow(client, context.tenantId, CalendarBlockKeyBuilder.calendarBlock(schoolId, blockId), unedited);
      } else {
        await this.calendarBlocks.deleteBlock(schoolId, blockId, context).catch((err) => {
          if ((err as { status?: number })?.status !== 404) throw err;
        });
      }
      await this.audit(context, schoolId, 'CALENDAR_BLOCK', blockId, run.runId);
    }
    if (deleteYear) {
      const days = (await this.yearCalendarDates(client, context, schoolId, targetYearId)) ?? [];
      if (days.length) {
        await this.dynamoDBClient.batchWriteItems(client, days.map((d) => ({
          DeleteRequest: { Key: { tenantId: context.tenantId, entityKey: d.entityKey } },
        })));
      }
    }

    for (const id of run.created.bellScheduleIds) {
      await this.deleteRow(client, context.tenantId, BellScheduleKeyBuilder.bellSchedule(schoolId, id), unedited);
      await this.audit(context, schoolId, 'BELL_SCHEDULE', id, run.runId);
    }

    for (const termId of run.created.termIds) {
      const key = EntityKeyBuilder.term(schoolId, targetYearId, termId);
      const term = await this.dynamoDBClient.getItem<GradingPeriod>(client, context.tenantId, key, true);
      if (!term) continue;
      await this.deleteRow(client, context.tenantId, key, unedited);
      // Only the session the rollover made for this term (its deterministic id); a session the school linked stays.
      if (term.academicSessionId && term.academicSessionId === rolloverSessionId(targetYearId, term.sequence)) {
        await this.deleteRow(client, context.tenantId, EntityKeyBuilder.academicSession(schoolId, term.academicSessionId), unedited);
      }
      await this.audit(context, schoolId, 'GRADING_PERIOD', termId, run.runId);
    }

    if (deleteYear) {
      await this.deleteRow(client, context.tenantId, EntityKeyBuilder.academicYear(schoolId, targetYearId), {
        cond: 'attribute_exists(entityKey) AND #v = :one AND #s = :planning AND isCurrent = :false',
        names: { '#v': 'version', '#s': 'status' },
        values: { ':one': 1, ':planning': 'planning', ':false': false },
      });
      await this.audit(context, schoolId, 'ACADEMIC_YEAR', targetYearId, run.runId);
    }
  }

  // ------------------------------------------------------------------
  // Executor
  // ------------------------------------------------------------------

  private async execute(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    leased: RolloverRun,
    startedMs: number,
  ): Promise<RolloverRun> {
    let run = leased;
    for (const step of SERVER_STEPS) {
      const state = run.steps[step];
      if (state.status === 'done' || state.status === 'skipped' || state.status === 'undone') continue;
      if (this.clock.now() - startedMs > STEP_BUDGET_MS) break;
      const nowIso = new Date(this.clock.now()).toISOString();
      run = await this.save(client, context, run, {
        steps: { ...run.steps, [step]: { status: 'running', startedAt: state.startedAt ?? nowIso } },
        leaseUntil: new Date(this.clock.now() + LEASE_MS).toISOString(),
      });
      try {
        const out = await this.runStep(step, client, context, run, startedMs);
        run = await this.save(client, context, run, {
          ...out.patch,
          steps: { ...run.steps, [step]: { ...out.state, startedAt: run.steps[step].startedAt } },
        });
        if (out.state.status === 'pending') break;
      } catch (err) {
        const failed: RolloverStepState = {
          status: 'failed',
          startedAt: run.steps[step].startedAt,
          finishedAt: new Date(this.clock.now()).toISOString(),
          error: errorOf(err),
        };
        this.logger.warn(`rollover run ${run.runId} step ${step} failed: ${failed.error?.code}`);
        run = await this.save(client, context, run, { steps: { ...run.steps, [step]: failed } });
        break;
      }
    }
    return this.save(client, context, run, { leaseUntil: undefined, status: deriveRunStatus(run.steps, false) });
  }

  private async runStep(
    step: ServerStep,
    client: DynamoDBDocumentClient,
    context: RequestContext,
    run: RolloverRun,
    startedMs: number,
  ): Promise<{ state: RolloverStepState; patch: Partial<RolloverRun> }> {
    return step === 'year' ? this.yearStep(context, run) : this.holidaysStep(client, context, run, startedMs);
  }

  private async yearStep(context: RequestContext, run: RolloverRun): Promise<{ state: RolloverStepState; patch: Partial<RolloverRun> }> {
    const res = await this.academicYears.rolloverAcademicYear(run.schoolId, run.sourceYearId, {
      dryRun: false,
      ...run.options.name ? { name: run.options.name } : {},
      ...run.options.shortName ? { shortName: run.options.shortName } : {},
      ...run.options.calendarSystem ? { calendarSystem: run.options.calendarSystem } : {},
      ...run.options.copyBellSchedules !== undefined ? { copyBellSchedules: run.options.copyBellSchedules } : {},
    }, context);
    const targetYearId = res.targetYear.yearId;
    if (!targetYearId) throw new Error('The rollover returned no target year id');
    const pre = run.preexisting;
    const termIds = res.terms.flatMap((t) => (t.termId && !pre.termIds.includes(t.termId) ? [t.termId] : []));
    const bellScheduleIds = res.bellSchedules.flatMap((b) =>
      b.action !== 'carry_forward' && b.bellScheduleId && !pre.bellScheduleIds.includes(b.bellScheduleId) ? [b.bellScheduleId] : []);
    return {
      state: {
        status: 'done',
        finishedAt: new Date(this.clock.now()).toISOString(),
        counts: {
          termsCreated: termIds.length,
          termsExisting: res.terms.length - termIds.length,
          bellSchedulesCreated: bellScheduleIds.length,
          bellSchedulesCarriedForward: res.summary.bellSchedulesCarriedForward,
        },
      },
      patch: {
        targetYearId,
        ...(bsYearOf(res.targetYear.startDateBS) ? { targetBsYear: bsYearOf(res.targetYear.startDateBS) } : {}),
        created: {
          ...run.created,
          ...(pre.yearExisted ? {} : { yearId: targetYearId }),
          termIds,
          bellScheduleIds,
        },
      },
    };
  }

  private async holidaysStep(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    run: RolloverRun,
    startedMs: number,
  ): Promise<{ state: RolloverStepState; patch: Partial<RolloverRun> }> {
    const want = run.options.holidays;
    const finishedAt = () => new Date(this.clock.now()).toISOString();
    if (!want) return { state: { status: 'skipped', note: 'NOT_REQUESTED', finishedAt: finishedAt() }, patch: {} };
    if (!run.targetYearId) throw new Error('The year step has not made the new year');
    if (!run.targetBsYear) return { state: { status: 'skipped', note: 'NOT_BIKRAM_SAMBAT', finishedAt: finishedAt() }, patch: {} };
    const resolved = resolveHolidaySeed(want.archetype, want.region ?? null, run.targetBsYear);
    if (!resolved.seed) return { state: { status: 'skipped', note: 'NO_SEED', finishedAt: finishedAt() }, patch: {} };

    const year = await this.academicYears.getAcademicYear(run.schoolId, run.targetYearId, context);
    const bodies = seedHolidayBodies(resolved.seed, year.startDate, year.endDate);
    const created = new Set(run.created.blockIds);
    const counts = { inSeed: bodies.length, created: 0, existed: 0, conflicts: 0 };
    let finished = true;
    for (const body of bodies) {
      if (this.clock.now() - startedMs > STEP_BUDGET_MS) { finished = false; break; }
      const dto: CreateCalendarBlockDto = {
        schoolId: run.schoolId,
        academicYearId: run.targetYearId,
        blockName: body.name,
        blockDescriptor: body.descriptor,
        startDate: body.startDate,
        endDate: body.endDate,
        childEventType: body.eventType,
        source: resolved.seed.source,
      } as CreateCalendarBlockDto;
      try {
        const block = await this.calendarBlocks.createBlock(dto, context) as { blockId: string; alreadyExisted?: boolean };
        if (block.alreadyExisted && run.preexisting.blockIds.includes(block.blockId)) {
          counts.existed++;
        } else {
          created.add(block.blockId);
          counts.created++;
        }
      } catch (err) {
        if (errorOf(err).code === 'BLOCK_CONFLICTS_OPERATOR_DATES') { counts.conflicts++; continue; }
        // Keep what this attempt made on the run before failing, so the undo still finds it.
        await this.save(client, context, run, { created: { ...run.created, blockIds: [...created] } });
        throw err;
      }
    }
    return {
      state: finished
        ? { status: 'done', finishedAt: finishedAt(), counts, ...(resolved.seed.source.status === 'provisional' ? { note: 'SEED_PROVISIONAL' } : {}) }
        : { status: 'pending', counts, note: 'TIME_BUDGET' },
      patch: { created: { ...run.created, blockIds: [...created] } },
    };
  }

  // ------------------------------------------------------------------
  // Storage helpers
  // ------------------------------------------------------------------

  private client(context: RequestContext): Promise<DynamoDBDocumentClient> {
    return this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
  }

  private readRun(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, sourceYearId: string, runId: string) {
    return this.dynamoDBClient.getItem<RolloverRun>(client, context.tenantId, RolloverRunKeys.run(schoolId, sourceYearId, runId), true);
  }

  private async mustReadRun(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, sourceYearId: string, runId: string): Promise<RolloverRun> {
    const run = await this.readRun(client, context, schoolId, sourceYearId, runId);
    if (!run || run.entityType !== 'ROLLOVER_RUN') {
      throw new NotFoundException({ code: 'ROLLOVER_RUN_NOT_FOUND', errorCode: 'ROLLOVER_RUN_NOT_FOUND', message: 'Rollover run not found' });
    }
    return run;
  }

  /** Take the run for this executor; refused while another executor's lease is live. */
  private async takeLease(client: DynamoDBDocumentClient, context: RequestContext, run: RolloverRun, nowMs: number): Promise<RolloverRun> {
    if (run.leaseUntil && Date.parse(run.leaseUntil) > nowMs) {
      throw new ConflictException({ code: 'ROLLOVER_RUN_BUSY', errorCode: 'ROLLOVER_RUN_BUSY', message: 'This run is in progress. Try again in a minute.' });
    }
    return this.save(client, context, run, { leaseUntil: new Date(nowMs + LEASE_MS).toISOString() });
  }

  /** Write the run with `patch` applied, only if nobody wrote it since we read it. */
  private async save(client: DynamoDBDocumentClient, context: RequestContext, run: RolloverRun, patch: Partial<RolloverRun>): Promise<RolloverRun> {
    const next: RolloverRun = {
      ...run,
      ...patch,
      updatedAt: new Date(this.clock.now()).toISOString(),
      updatedBy: context.userId,
      version: run.version + 1,
    };
    if ('leaseUntil' in patch && patch.leaseUntil === undefined) delete next.leaseUntil;
    try {
      await client.send(new PutCommand({
        TableName: this.dynamoDBClient.getTableName(),
        Item: next,
        ConditionExpression: '#v = :v',
        ExpressionAttributeNames: { '#v': 'version' },
        ExpressionAttributeValues: { ':v': run.version },
      }));
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'ROLLOVER_RUN_CHANGED', errorCode: 'ROLLOVER_RUN_CHANGED', message: 'The run changed while this request ran. Reload it.' });
      }
      throw err;
    }
    return next;
  }

  private async deleteRow(
    client: DynamoDBDocumentClient,
    tenantId: string,
    entityKey: string,
    guard: { cond: string; names: Record<string, string>; values: Record<string, unknown> },
  ): Promise<void> {
    try {
      await client.send(new DeleteCommand({
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId, entityKey },
        ConditionExpression: guard.cond,
        ExpressionAttributeNames: guard.names,
        ExpressionAttributeValues: guard.values,
      }));
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        const row = await this.dynamoDBClient.getItem(client, tenantId, entityKey, true);
        if (!row) return; // already gone: a retried undo converges
        throw new ConflictException({
          code: 'ROLLOVER_UNDO_ROW_CHANGED',
          errorCode: 'ROLLOVER_UNDO_ROW_CHANGED',
          message: 'A row the run made changed during the undo. Nothing after it was removed; check and retry.',
        });
      }
      throw err;
    }
  }

  private yearBlocks(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, yearId: string): Promise<CalendarBlock[]> {
    return queryEveryPage<CalendarBlock>(
      this.dynamoDBClient, client, context.tenantId, CalendarBlockKeyBuilder.calendarBlocksPrefix(schoolId),
      'entityType = :entityType AND academicYearId = :yearId', { ':entityType': 'CALENDARBLOCK', ':yearId': yearId }, 500, true,
    );
  }

  /** The year's calendar-date rows, or null past the read ceiling. */
  private async yearCalendarDates(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, yearId: string): Promise<CalendarDate[] | null> {
    const rows = await queryEveryPage<CalendarDate>(
      this.dynamoDBClient, client, context.tenantId, CalendarDateKeyBuilder.calendarDatesPrefix(schoolId),
      'entityType = :entityType AND academicYearId = :yearId', { ':entityType': 'CALENDARDATE', ':yearId': yearId }, 500, true,
    );
    return rows.length > MAX_ROWS ? null : rows;
  }

  private audit(
    context: RequestContext,
    schoolId: string,
    targetEntity: 'CALENDAR_BLOCK' | 'BELL_SCHEDULE' | 'GRADING_PERIOD' | 'ACADEMIC_YEAR',
    id: string,
    runId: string,
  ): Promise<void> {
    return this.auditedWrite.emit(context, {
      schoolId,
      targetEntity,
      targetEntityId: id,
      action: 'delete',
      changes: [{ field: 'rolloverRunId', oldValue: runId, newValue: null }],
      reason: 'Year rollover undo',
    });
  }
}
