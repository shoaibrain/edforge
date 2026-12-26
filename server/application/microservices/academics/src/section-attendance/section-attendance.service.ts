import { withoutStaffNotes } from '../common/mappers/enrollment.mapper';
/**
 * Section Attendance Service (Ed-Fi: StudentSectionAttendanceEvent)
 *
 * Manages per-section attendance records. Each student gets one record
 * per section per date, keyed by SEC_ATTEND#{date}#{sectionId}#{studentId}.
 *
 * This is the primary attendance entry point for teachers — school-level
 * attendance is derived from section records (Sprint 2).
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import {
  parseStudentCardCode,
  type AttendanceScanBatchDto,
  type AttendanceScanBatchResponseDto,
  type AttendanceScanResultDto,
} from '@aibrains/shared-types';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { membershipsOn, scanMutationId, scanTargets } from './attendance-scan';
import { SECTION_OPEN, assertSectionOpen, sectionLockEnforced } from '../common/section-state';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, coverScope, type DataScope } from '../common/services/data-scope.service';
import {
  SectionAttendance,
  createSectionAttendanceEntity,
} from '../common/entities/section-attendance.entity';
import { CourseSection } from '../common/entities/course.entity';
import { Student } from '../common/entities/student.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateSectionAttendanceDto,
  BulkSectionAttendanceDto,
  UpdateSectionAttendanceDto,
  SectionAttendanceResponseDto,
  BulkSectionAttendanceResponseDto,
  SectionAttendanceRangeResponseDto,
  sectionAttendanceRangeQuerySchema,
  SECTION_ATTENDANCE_RANGE_MAX_DAYS,
} from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, flag, localIsoDate, queryEveryPage } from '@app/common-utils';
import { CutoverGate } from '../attendance-day/cutover-gate';
import { AttendanceDayWriter, type DayWriteRequest, type ReplayableOutcome } from '../attendance-day/attendance-day-writer';
import { recordedContextFor, type RecordedContext } from './recorded-context';
import { staffOnDate } from '../sections/section-staff';
import { assertExcusedOnLateOnly, excusedAfter, isLate } from './excused-late';
import { markEvent } from './mark-event';
import { enumerateDatesUTC } from '../attendance/attendance.service';
import {
  sectionAttendanceEntityToDto,
  createBulkSectionAttendanceResponse,
} from '../common/mappers/section-attendance.mapper';
import { populateEdFiDescriptors } from '../common/mappers/edfi-attendance-descriptors';
import { rosterIdsOn, rosterOn, rosterRows } from '../sections/roster-as-of';
import { teachesOnDate } from '../sections/section-staff';
import { attendanceWriteBlock } from '../common/section-operational';
import { refreshAttendanceTaken } from './attendance-taken';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { assertAttendanceDate, identityAttendanceDateReads } from '../common/attendance-date';
import { resolveAttendanceYear, YearSpan } from './attendance-year';
import { SchoolAttendancDerivationService } from '../common/services/school-attendance-derivation.service';

// In-memory caches
interface YearCacheEntry {
  data: YearSpan | null;
  cachedAt: number;
}
interface StudentNameCacheEntry {
  name: string;
  cachedAt: number;
}

const CALENDAR_CACHE_TTL_MS = 5 * 60 * 1000;
const STUDENT_NAME_CACHE_TTL_MS = 5 * 60 * 1000;

const SAVED = new Set(['created', 'updated', 'cleared']);

/** A single-row save's outcome as the route's answer: nothing for a save, else the matching 4xx. */
export function throwUnlessSaved(o: ReplayableOutcome): void {
  if (o.result !== 'conflict' && o.result !== 'refused' && o.result !== 'failed') return;
  const meta = { studentId: o.studentId, ...('currentVersion' in o && { currentVersion: o.currentVersion }) };
  if (o.code === 'SECTION_NOT_FOUND') throw new NotFoundException({ code: o.code, message: 'Classroom not found.', meta });
  const messages: Record<string, string> = {
    ATTENDANCE_VERSION_CONFLICT: 'This mark changed since you loaded it. Refresh and try again.',
    SECTION_DELETED: 'This classroom was deleted.',
    SECTION_CLOSED: 'This classroom is closed; reopen it to make changes.',
    ATTENDANCE_STUDENT_NOT_ON_ROSTER: 'This student is not on the classroom roster on that date.',
    IDEMPOTENCY_CONFLICT: 'This save was already used for different marks. Save again.',
  };
  throw new ConflictException({ code: o.code, message: messages[o.code] ?? 'The mark was not saved.', meta });
}

/** #1722: how long a save waits for its recorded context before saving without it. */
export const RECORDED_CONTEXT_MS = 1500;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** The classroom is one of the caller's current ones, or one they cover. */
const teachesClass = (scope: DataScope, sectionId: string): boolean =>
  scope.type === 'section' && !!scope.staffId && !!scope.sectionIds?.includes(sectionId);

const taughtOn = (scope: DataScope, section: CourseSection, date: string): boolean =>
  scope.coverDate === date || teachesOnDate(section, scope.staffId!, date);

function notTaught(date: string, studentIds: string[]): ForbiddenException {
  return new ForbiddenException({
    code: 'ATTENDANCE_CLASSROOM_NOT_TAUGHT_ON_DATE',
    message: `You did not teach this classroom on ${date}, so you cannot mark students who have since left it.`,
    meta: { date, studentIds },
  });
}

function notOnRoster(date: string, studentIds: string[], names?: Map<string, string>): ConflictException {
  const named = studentIds.map((id) => names?.get(id)).filter(Boolean);
  const who = named.length === studentIds.length ? named.join(', ') : studentIds.length === 1 ? 'A student' : `${studentIds.length} students`;
  return new ConflictException({
    code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER',
    message: `${who} ${studentIds.length === 1 ? 'was' : 'were'} not in this classroom on ${date}.`,
    meta: { date, studentIds },
  });
}

/** A parent or student reads the mark and the reason, not staff's notes. */
const forScope = <T extends { notes?: string }>(scope: { type: string }, dto: T): T =>
  scope.type === 'student' ? withoutStaffNotes(dto) : dto;

@Injectable()
export class SectionAttendanceService {
  private readonly logger = new Logger(SectionAttendanceService.name);
  private readonly studentNameCache = new Map<string, StudentNameCacheEntry>();
  private readonly yearCache = new Map<string, YearCacheEntry>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly derivationService: SchoolAttendancDerivationService,
    private readonly audit: AcademicAuditService,
  ) {}

  private writer?: AttendanceDayWriter;

  private gate?: CutoverGate;

  /**
   * ATT-S1.03 (#1659): with `acadDayState` on, every roll-call write goes
   * through the day-state protocol; #1661: only once the tenant's cutover gate
   * is recorded, so enforcement cannot start before the parity run passes.
   */
  private async dayStateOn(context: RequestContext): Promise<boolean> {
    if (!(await academicFlagOn('acadDayState', context.tenantId))) return false;
    this.gate ??= new CutoverGate(this.dynamoDBClient);
    return this.gate.isOpen(await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken), context.tenantId);
  }

  private async writeDay(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    req: Omit<DayWriteRequest, 'policy' | 'mutationId'> & { mutationId?: string },
  ): Promise<ReplayableOutcome[]> {
    const policy = await this.derivationService.requiredPolicy(req.schoolId, context.tenantId, context.userId, context.jwtToken);
    this.writer ??= new AttendanceDayWriter(this.dynamoDBClient, this.audit);
    const outcomes = await this.writer.write(client, context, { ...req, policy, mutationId: req.mutationId ?? uuid() });
    for (const o of outcomes) {
      if (!SAVED.has(o.result)) continue;
      this.derivationService.projectDayState(context.tenantId, o.studentId, req.schoolId, req.date, context.jwtToken, context.userId)
        .catch(err => this.logger.error('Failed to project the school day', err));
    }
    return outcomes;
  }

  private async savedMark(client: DynamoDBDocumentClient, context: RequestContext, date: string, sectionId: string, studentId: string): Promise<SectionAttendanceResponseDto> {
    const mark = await this.dynamoDBClient.getItem<SectionAttendance>(client, context.tenantId, EntityKeyBuilder.sectionAttendance(date, sectionId, studentId), true);
    if (!mark) throw new NotFoundException({ code: 'SECTION_ATTENDANCE_NOT_FOUND', message: 'Section attendance record not found' });
    return sectionAttendanceEntityToDto(mark);
  }

  // ============================================================================
  // RECORD SINGLE SECTION ATTENDANCE
  // ============================================================================

  async recordSectionAttendance(
    dto: CreateSectionAttendanceDto,
    context: RequestContext,
  ): Promise<SectionAttendanceResponseDto> {
    this.logger.debug(`recordSectionAttendance: entry, sectionId=${dto.sectionId}, studentId=${dto.studentId}, schoolId=${dto.schoolId}, date=${dto.date}, status=${dto.status}`);
    const week = await this.validateInstructionalDay(dto.schoolId, dto.date, context);

    // #2392: a cover teacher marks the covered classroom on the cover day only.
    const scope = await coverScope(
      this.dataScopeService, await this.dataScopeService.resolveScope(context.userId, dto.schoolId, context), dto.schoolId, dto.sectionId, context, dto.date);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.assertMayMark(client, context, scope, dto.schoolId, dto.sectionId, dto.date, [dto.studentId]);
    await this.dataScopeService.checkSectionWrite(dto.schoolId, dto.sectionId, context, 'sectionAttendance.record', scope);
    const section = await this.loadSection(client, context.tenantId, dto.schoolId, dto.sectionId);
    assertSectionTakesAttendance(section, dto.sectionId);
    await assertSectionOpen(this.dynamoDBClient, context, dto.schoolId, dto.sectionId, 'sectionAttendance.record', section);
    await this.assertTakesRollCall(context, section, dto.date, week);
    assertExcusedOnLateOnly(dto.status, dto.excused);
    const academicYearId = await this.attendanceYear(section, dto.academicYearId, dto.schoolId, dto.date, context);
    const now = new Date().toISOString();

    await this.assertOnRoster(client, context, dto.schoolId, dto.sectionId, dto.date, [dto.studentId]);

    if (await this.dayStateOn(context)) {
      const names = await this.resolveStudentNames(client, context.tenantId, [dto.studentId]);
      const [outcome] = await this.writeDay(client, context, {
        schoolId: dto.schoolId, sectionId: dto.sectionId, date: dto.date, academicYearId, mutationId: dto.mutationId,
        recordedContext: this.recordedContext(section, dto.schoolId, dto.date, context),
        rows: [{
          studentId: dto.studentId, op: 'set', status: dto.status, reason: dto.excuseReason, note: dto.notes,
          excused: dto.excused, checkInTime: dto.checkInTime, studentName: names.get(dto.studentId), expectedVersion: dto.expectedVersion ?? 'any',
        }],
      });
      throwUnlessSaved(outcome);
      await this.refreshTaken(client, context, dto.schoolId, dto.sectionId, dto.date);
      return this.savedMark(client, context, dto.date, dto.sectionId, dto.studentId);
    }

    // Check if record already exists for this student+section+date
    const existing = await this.dynamoDBClient.getItem<SectionAttendance>(
      client,
      context.tenantId,
      EntityKeyBuilder.sectionAttendance(dto.date, dto.sectionId, dto.studentId),
    );

    if (existing) {
      this.logger.debug(`recordSectionAttendance: existing record found, delegating to update`);
      return this.updateSectionAttendance(
        dto.date, dto.sectionId, dto.studentId,
        { status: dto.status, notes: dto.notes, excuseReason: dto.excuseReason, excused: dto.excused, ...(dto.expectedVersion !== undefined && { expectedVersion: dto.expectedVersion }) },
        context,
      );
    }

    // Resolve student name and course name
    const nameMap = await this.resolveStudentNames(client, context.tenantId, [dto.studentId]);
    const studentName = nameMap.get(dto.studentId);
    const courseName = section?.courseName;

    const entity = createSectionAttendanceEntity(
      context.tenantId,
      uuid(),
      dto.studentId,
      dto.schoolId,
      dto.sectionId,
      dto.date,
      {
        status: dto.status,
        studentName,
        courseName,
        academicYearId,
        checkInTime: dto.checkInTime,
        checkOutTime: dto.checkOutTime,
        sectionAttendanceDuration: dto.durationMinutes,
        note: dto.notes,
        reason: dto.excuseReason,
        ...(excusedAfter(dto.status, dto.excused) && { excused: true }),
        ...populateEdFiDescriptors(dto.status, dto.excuseReason, excusedAfter(dto.status, dto.excused)),
        recordedContext: await this.recordedContext(section, dto.schoolId, dto.date, context)(),
        parentNotified: dto.parentNotified,
        parentNotifiedAt: dto.parentNotifiedAt,
        recordedBy: context.userId,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      },
    );

    await this.audit.put(client, context, entity, undefined, markEvent(dto.schoolId, entity.entityKey, undefined, entity));

    this.eventsService.publishSectionAttendanceRecorded(
      context.tenantId, dto.sectionId, dto.studentId,
      dto.schoolId, dto.date, dto.status,
    ).catch(err => this.logger.error('Failed to publish SectionAttendanceRecorded event', err));

    // Derive school-level attendance (fire-and-forget)
    this.derivationService.deriveSchoolAttendance(
      context.tenantId, dto.studentId, dto.schoolId,
      dto.date, context.jwtToken, context.userId,
    ).catch(err => this.logger.error('Failed to derive school attendance', err));

    await this.refreshTaken(client, context, dto.schoolId, dto.sectionId, dto.date);
    this.logger.debug(`recordSectionAttendance: created new record for studentId=${dto.studentId}, sectionId=${dto.sectionId}`);
    return sectionAttendanceEntityToDto(entity);
  }

  // ============================================================================
  // RECORD BULK SECTION ATTENDANCE
  // ============================================================================

  async recordBulkSectionAttendance(
    bulkDto: BulkSectionAttendanceDto,
    context: RequestContext,
  ): Promise<BulkSectionAttendanceResponseDto> {
    this.logger.debug(`recordBulkSectionAttendance: entry, sectionId=${bulkDto.sectionId}, schoolId=${bulkDto.schoolId}, date=${bulkDto.date}, batchSize=${bulkDto.records.length}`);
    if (!bulkDto.sectionId) {
      throw new BadRequestException('sectionId is required for section attendance');
    }

    const week = await this.validateInstructionalDay(bulkDto.schoolId, bulkDto.date, context);

    const writeScope = await coverScope(
      this.dataScopeService, await this.dataScopeService.resolveScope(context.userId, bulkDto.schoolId, context), bulkDto.schoolId, bulkDto.sectionId, context, bulkDto.date);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // Judged by the classroom's roll on the date, and all or nothing: a screen may not show which rows were left out.
    await this.assertMayMark(client, context, writeScope, bulkDto.schoolId, bulkDto.sectionId, bulkDto.date, bulkDto.records.map((r) => r.studentId));
    await this.dataScopeService.checkSectionWrite(bulkDto.schoolId, bulkDto.sectionId, context, 'sectionAttendance.bulk', writeScope);
    const section = await this.loadSection(client, context.tenantId, bulkDto.schoolId, bulkDto.sectionId);
    assertSectionTakesAttendance(section, bulkDto.sectionId);
    await assertSectionOpen(this.dynamoDBClient, context, bulkDto.schoolId, bulkDto.sectionId, 'sectionAttendance.bulk', section);
    await this.assertTakesRollCall(context, section, bulkDto.date, week);
    const academicYearId = await this.attendanceYear(section, bulkDto.academicYearId, bulkDto.schoolId, bulkDto.date, context);
    for (const r of bulkDto.records) assertExcusedOnLateOnly(r.status, r.excused);
    const now = new Date().toISOString();
    const courseName = section?.courseName;

    // A row for a student not in the classroom that day is left out and named; the rest are saved.
    const offRoster = await this.offRoster(client, context, bulkDto.schoolId, bulkDto.sectionId, bulkDto.date, bulkDto.records.map((r) => r.studentId));
    if (offRoster.length === new Set(bulkDto.records.map((r) => r.studentId)).size) throw notOnRoster(bulkDto.date, offRoster);
    const records = bulkDto.records.filter((r) => !offRoster.includes(r.studentId));

    const results = {
      created: 0,
      updated: 0,
      errors: [] as Array<{ studentId: string; error: string }>,
    };

    // Resolve student names
    const studentIds = bulkDto.records.map(r => r.studentId);
    const dtoNameMap = new Map<string, string>();
    for (const r of bulkDto.records) {
      if (r.studentName) dtoNameMap.set(r.studentId, r.studentName);
    }
    const idsNeedingLookup = studentIds.filter(id => !dtoNameMap.has(id));
    const resolvedNames = idsNeedingLookup.length > 0
      ? await this.resolveStudentNames(client, context.tenantId, idsNeedingLookup)
      : new Map<string, string>();
    const studentNameMap = new Map([...resolvedNames, ...dtoNameMap]);
    const recordedContext = this.recordedContext(section, bulkDto.schoolId, bulkDto.date, context);

    const dayState = await this.dayStateOn(context);
    let outcomes: ReplayableOutcome[] | undefined;
    if (dayState) {
      outcomes = await this.writeDay(client, context, {
        schoolId: bulkDto.schoolId, sectionId: bulkDto.sectionId, date: bulkDto.date, academicYearId, mutationId: bulkDto.mutationId, recordedContext,
        rows: bulkDto.records.map((r) => ({
          studentId: r.studentId, op: 'set' as const, status: r.status,
          reason: r.excuseReason?.trim() || r.excuseType, excused: r.excused, note: r.notes, checkInTime: r.checkInTime,
          studentName: studentNameMap.get(r.studentId), expectedVersion: r.expectedVersion ?? 'any',
        })),
      });
      for (const o of outcomes) {
        if (o.result === 'created') results.created++;
        else if (o.result === 'updated') results.updated++;
        else if (o.result === 'conflict' || o.result === 'refused' || o.result === 'failed') results.errors.push({ studentId: o.studentId, error: o.code });
      }
    }

    // Batch existence check — keys include sectionId so records are section-scoped
    const existingKeys = records.map(r => ({
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.sectionAttendance(bulkDto.date, bulkDto.sectionId, r.studentId),
    }));
    let existingRecords: SectionAttendance[] = [];
    try {
      if (!dayState) existingRecords = await this.dynamoDBClient.batchGetItems<SectionAttendance>(client, existingKeys);
    } catch (error) {
      this.logger.warn(`Batch existence check failed, falling back to individual creates: ${error}`);
    }
    const existingMap = new Map<string, SectionAttendance>();
    for (const a of existingRecords) {
      existingMap.set(a.studentId, a);
    }

    if (!dayState) results.errors.push(...offRoster.map((studentId) => ({ studentId, error: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' })));

    const written = new Map<string, { result: 'created' | 'updated' | 'unchanged'; version: number }>();
    // With day state off, a row is checked against the version the page read only while versionCheck is on.
    const versionChecked = !dayState && (await flag('academics', 'versionCheck')) === 'on';
    const conflicts = new Map<string, number>();
    const conflict = (studentId: string, currentVersion: number) => {
      conflicts.set(studentId, currentVersion);
      results.errors.push({ studentId, error: 'ATTENDANCE_VERSION_CONFLICT' });
    };

    for (const record of dayState ? [] : records) {
      const expected = versionChecked ? record.expectedVersion : undefined;
      const rowKey = EntityKeyBuilder.sectionAttendance(bulkDto.date, bulkDto.sectionId, record.studentId);
      const guard = expected === undefined ? undefined
        : expected === 0 ? 'attribute_not_exists(#version) OR #version = :expectedVersion' : '#version = :expectedVersion';
      try {
        const resolvedName = studentNameMap.get(record.studentId);
        // A row the page read but the batch read missed is read again before it counts as gone.
        const existing = existingMap.get(record.studentId)
          ?? (expected ? (await this.dynamoDBClient.getItem<SectionAttendance>(client, context.tenantId, rowKey, true)) ?? undefined : undefined);

        // Sprint 1.2–1.4 — normalized attendance reason for this record. Prefer
        // the free-text excuseReason, fall back to the enum excuseType. This is
        // what gets persisted AND what the Ed-Fi descriptors derive from — NOT
        // `notes`, which the bulk path previously mis-used. A blank/whitespace
        // excuseReason is treated as absent (a `??` alone would let '' override
        // excuseType and persist an empty reason).
        const normalizedExcuseReason = record.excuseReason?.trim();
        const reason = normalizedExcuseReason ? normalizedExcuseReason : record.excuseType;

        const excused = excusedAfter(record.status, record.excused, existing?.excused);

        // A row that already says what is being saved is no conflict: a retry of a save that landed.
        if (existing) {
          // No-op detection: skip if nothing changed (don't count as updated).
          // Reason is part of the record's identity — a reason-only edit IS a change.
          if (
            existing.status === record.status &&
            (existing.note || null) === (record.notes || null) &&
            (existing.checkInTime || null) === (record.checkInTime || null) &&
            (existing.reason || null) === (reason || null) &&
            (existing.excused === true) === excused
          ) {
            written.set(record.studentId, { result: 'unchanged', version: existing.version ?? 0 });
            continue;
          }
        }

        if (expected !== undefined && expected !== (existing?.version ?? 0)) {
          conflict(record.studentId, existing?.version ?? 0);
          continue;
        }

        if (existing) {

          // Update existing section attendance record (re-derive Ed-Fi descriptors
          // from the reason, not the free-text note).
          const edfi = populateEdFiDescriptors(record.status, reason, excused);
          const updateExpr =
            'SET #status = :status, checkInTime = :checkInTime, note = :note, reason = :reason, ' +
            'studentName = :studentName, updatedAt = :updatedAt, updatedBy = :updatedBy, ' +
            'attendanceEventCategory = :aec, educationalEnvironment = :ee, attendanceEventReason = :aer, ' +
            '#version = if_not_exists(#version, :zero) + :inc';
          const updateValues: Record<string, any> = {
            ':status': record.status,
            ':checkInTime': record.checkInTime || null,
            ':note': record.notes || null,
            ':reason': reason || null,
            ':studentName': resolvedName,
            ':updatedAt': now,
            ':updatedBy': context.userId,
            ':aec': edfi.attendanceEventCategory,
            ':ee': edfi.educationalEnvironment,
            ':aer': edfi.attendanceEventReason || null,
            ':inc': 1,
            ':zero': 0,
          };

          let expr = updateExpr;
          if (!existing.academicYearId && academicYearId) {
            expr += ', academicYearId = :year';
            updateValues[':year'] = academicYearId;
          }
          if (excused) {
            expr += ', excused = :excused';
            updateValues[':excused'] = true;
          } else if (existing.excused) {
            expr += ' REMOVE excused';
          }
          if (guard) updateValues[':expectedVersion'] = expected;
          await this.audit.update(
            client,
            context,
            rowKey,
            expr,
            updateValues,
            guard,
            { '#status': 'status', '#version': 'version' },
            markEvent(bulkDto.schoolId, rowKey, existing, { status: record.status, reason: reason || undefined, note: record.notes, excused }),
          );
          results.updated++;
          written.set(record.studentId, { result: 'updated', version: (existing.version ?? 0) + 1 });
        } else {
          // Create new record with TOCTOU protection
          const entity = createSectionAttendanceEntity(
            context.tenantId,
            uuid(),
            record.studentId,
            bulkDto.schoolId,
            bulkDto.sectionId,
            bulkDto.date,
            {
              status: record.status,
              studentName: resolvedName,
              courseName,
              academicYearId,
              checkInTime: record.checkInTime,
              note: record.notes,
              reason,
              ...(excused && { excused }),
              ...populateEdFiDescriptors(record.status, reason, excused),
              recordedContext: await recordedContext(),
              recordedBy: context.userId,
              createdAt: now,
              createdBy: context.userId,
              updatedAt: now,
              updatedBy: context.userId,
              version: 1,
            },
          );

          try {
            await this.audit.put(client, context, entity, 'attribute_not_exists(entityKey)', markEvent(bulkDto.schoolId, entity.entityKey, undefined, entity));
            results.created++;
            written.set(record.studentId, { result: 'created', version: 1 });
          } catch (putError: any) {
            if (putError.name === 'ConditionalCheckFailedException') {
              // Concurrent create — fall through to update
              this.logger.debug(`Concurrent create for student ${record.studentId} in section ${bulkDto.sectionId}, updating`);
              const fallbackEdfi = populateEdFiDescriptors(record.status, reason, excused);
              const fallbackUpdateExpr =
                'SET #status = :status, checkInTime = :checkInTime, note = :note, reason = :reason, ' +
                'studentName = :studentName, updatedAt = :updatedAt, updatedBy = :updatedBy, ' +
                'attendanceEventCategory = :aec, educationalEnvironment = :ee, attendanceEventReason = :aer, ' +
                '#version = if_not_exists(#version, :zero) + :inc'
                // A late save that says nothing leaves the other writer's flag alone.
                + (excused ? ', excused = :excused' : !isLate(record.status) || record.excused === false ? ' REMOVE excused' : '');
              await this.audit.update(
                client,
                context,
                entity.entityKey,
                fallbackUpdateExpr,
                {
                  ':status': record.status,
                  ':checkInTime': record.checkInTime || null,
                  ':note': record.notes || null,
                  ':reason': reason || null,
                  ':studentName': resolvedName,
                  ':updatedAt': now,
                  ':updatedBy': context.userId,
                  ':aec': fallbackEdfi.attendanceEventCategory,
                  ':ee': fallbackEdfi.educationalEnvironment,
                  ':aer': fallbackEdfi.attendanceEventReason || null,
                  ':inc': 1,
                  ':zero': 0,
                  ...(excused && { ':excused': true }),
                  ...(guard && { ':expectedVersion': expected }),
                },
                guard,
                { '#status': 'status', '#version': 'version' },
                markEvent(bulkDto.schoolId, entity.entityKey, undefined, entity),
              );
              results.updated++;
              written.set(record.studentId, { result: 'updated', version: 2 });
            } else {
              throw putError;
            }
          }
        }
      } catch (error: any) {
        if (guard && error.name === 'ConditionalCheckFailedException') {
          const now = await this.dynamoDBClient.getItem<SectionAttendance>(client, context.tenantId, rowKey, true);
          conflict(record.studentId, now?.version ?? 0);
          continue;
        }
        this.logger.error(`Error recording attendance for student ${record.studentId}: ${error.message}`);
        results.errors.push({ studentId: record.studentId, error: error.message });
      }
    }

    // With a row left out or changed elsewhere, every row needs its own answer: the web app reads bare `errors` as
    // "send it all again", and a student who was not in the classroom never will be.
    if (!dayState && (offRoster.length || conflicts.size)) {
      outcomes = [...new Set(bulkDto.records.map((r) => r.studentId))].map((studentId): ReplayableOutcome => {
        if (offRoster.includes(studentId)) return { studentId, result: 'refused', code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' };
        const currentVersion = conflicts.get(studentId);
        if (currentVersion !== undefined) return { studentId, result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion };
        const row = written.get(studentId);
        return row ? { studentId, ...row } : { studentId, result: 'failed', code: 'ATTENDANCE_WRITE_FAILED' };
      });
    }

    // Publish event (non-blocking)
    const saved = records.filter(r => !conflicts.has(r.studentId));
    const presentCount = saved.filter(r =>
      ['present', 'late', 'remote'].includes(r.status),
    ).length;
    const absentCount = saved.filter(r => r.status === 'absent').length;

    this.eventsService.publishBulkSectionAttendanceRecorded(
      context.tenantId, bulkDto.sectionId, bulkDto.schoolId, bulkDto.date,
      results.created + results.updated, presentCount, absentCount,
    ).catch(err => this.logger.error('Failed to publish BulkSectionAttendanceRecorded event', err));

    // Derive school-level attendance for all processed students (fire-and-forget)
    const processedStudentIds = records
      .filter(r => !results.errors.find(e => e.studentId === r.studentId))
      .map(r => r.studentId);
    for (const sid of dayState ? [] : processedStudentIds) {
      this.derivationService.deriveSchoolAttendance(
        context.tenantId, sid, bulkDto.schoolId,
        bulkDto.date, context.jwtToken, context.userId,
      ).catch(err => this.logger.error(`Failed to derive school attendance for ${sid}`, err));
    }

    await this.refreshTaken(client, context, bulkDto.schoolId, bulkDto.sectionId, bulkDto.date);

    this.logger.debug(`recordBulkSectionAttendance: completed, created=${results.created}, updated=${results.updated}, errors=${results.errors.length}`);
    return {
      ...createBulkSectionAttendanceResponse(bulkDto.date, bulkDto.schoolId, bulkDto.sectionId, results),
      ...(outcomes && { outcomes }),
    };
  }

  // ============================================================================
  // QUERY SECTION ATTENDANCE BY DATE
  // ============================================================================

  async getSectionAttendanceByDate(
    sectionId: string,
    schoolId: string,
    date: string,
    context: RequestContext,
    limit = 100,
  ): Promise<PaginatedResult<SectionAttendanceResponseDto>> {
    this.logger.debug(`getSectionAttendanceByDate: entry, sectionId=${sectionId}, schoolId=${schoolId}, date=${date}, limit=${limit}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // #1665 — a section's marks for one date are bounded by its roster, so
    // read every page: a roll call built from the first `limit` rows would
    // show later students unmarked and could overwrite them on Save.
    const items = await queryEveryPage<SectionAttendance>(async (startKey, pageSize) => {
      const page = await this.dynamoDBClient.queryGSI<SectionAttendance>(
        client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), `SEC_ATTEND#${sectionId}#`,
        'begins_with', undefined, undefined, undefined, pageSize, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    }, Math.max(limit, 100));
    const result = { items, lastEvaluatedKey: undefined, hasMore: false };

    // Data scope filter (#2392: plus the classroom the caller covers, on the cover day)
    const scope = await coverScope(
      this.dataScopeService, await this.dataScopeService.resolveScope(context.userId, schoolId, context), schoolId, sectionId, context, date);
    const [{ scope: register }] = await this.registerScopes(client, context, schoolId, sectionId, [{ date, scope, studentIds: items.map((i) => i.studentId) }]);
    const filtered = result.items.filter(
      item => this.dataScopeService.isStudentInScope(register, item.studentId),
    );

    this.logger.debug(`getSectionAttendanceByDate: found ${result.items.length} records, ${filtered.length} after scope filter`);
    return {
      items: filtered.map(entity => forScope(scope, sectionAttendanceEntityToDto(entity))),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * ACAD-4.B02 (#1252.2): the classroom's records from `from` to `to`, grouped
   * by date. Only dates with records are listed: which days are school days
   * is the S7 school-calendar service's to say. Every page of every date is read.
   */
  async getSectionAttendanceRange(
    query: { sectionId?: string; schoolId?: string; from?: string; to?: string },
    context: RequestContext,
  ): Promise<SectionAttendanceRangeResponseDto> {
    const parsed = sectionAttendanceRangeQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'SECTION_ATTENDANCE_RANGE_INVALID',
        message: 'sectionId, schoolId, from and to (YYYY-MM-DD) are required.',
        meta: { fields: [...new Set(parsed.error.issues.map((i) => i.path.join('.')))] },
      });
    }
    const { sectionId, schoolId, from, to } = parsed.data;
    const dates = enumerateDatesUTC(from, to);
    if (dates.length === 0 || dates.length > SECTION_ATTENDANCE_RANGE_MAX_DAYS) {
      throw new BadRequestException({
        code: 'SECTION_ATTENDANCE_RANGE_INVALID',
        message: `from must not be after to, and the range covers at most ${SECTION_ATTENDANCE_RANGE_MAX_DAYS} days.`,
        meta: { from, to, maxDays: SECTION_ATTENDANCE_RANGE_MAX_DAYS },
      });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    // #2392: a covered classroom is readable for the cover day only, never the rest of the range.
    const covered = await coverScope(this.dataScopeService, scope, schoolId, sectionId, context);
    const scopeOn = (date: string) => (covered.coverDate === date ? covered : scope);
    const perDate = await Promise.all(dates.map((date) => queryEveryPage<SectionAttendance>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionAttendance>(
        client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), `SEC_ATTEND#${sectionId}#`,
        'begins_with', undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    })));
    const registers = await this.registerScopes(client, context, schoolId, sectionId,
      dates.map((date, i) => ({ date, scope: scopeOn(date), studentIds: perDate[i].map((item) => item.studentId) })));
    const grouped = dates
      .map((date, i) => ({
        date,
        items: perDate[i]
          .filter((item) => this.dataScopeService.isStudentInScope(registers[i].scope, item.studentId))
          .map((item) => forScope(scopeOn(date), sectionAttendanceEntityToDto(item))),
      }))
      .filter((d) => d.items.length > 0);
    this.logger.debug(`getSectionAttendanceRange: sectionId=${sectionId} ${from}..${to} dates=${grouped.length}`);
    return { sectionId, schoolId, from, to, dates: grouped };
  }

  // ============================================================================
  // UPDATE SECTION ATTENDANCE
  // ============================================================================

  async updateSectionAttendance(
    date: string,
    sectionId: string,
    studentId: string,
    updateDto: UpdateSectionAttendanceDto,
    context: RequestContext,
  ): Promise<SectionAttendanceResponseDto> {
    this.logger.debug(`updateSectionAttendance: entry, sectionId=${sectionId}, studentId=${studentId}, date=${date}, newStatus=${updateDto.status || 'unchanged'}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const existing = await this.dynamoDBClient.getItem<SectionAttendance>(
      client,
      context.tenantId,
      EntityKeyBuilder.sectionAttendance(date, sectionId, studentId),
    );

    if (!existing) {
      throw new NotFoundException('Section attendance record not found');
    }

    // Validate data scope
    const scope = await coverScope(
      this.dataScopeService, await this.dataScopeService.resolveScope(context.userId, existing.schoolId, context), existing.schoolId, sectionId, context, date);
    const [{ scope: register }] = await this.registerScopes(client, context, existing.schoolId, sectionId, [{ date, scope, studentIds: [studentId] }]);
    if (!this.dataScopeService.isStudentInScope(register, studentId)) {
      throw new ForbiddenException('You do not have access to update this attendance record');
    }
    await this.dataScopeService.checkSectionWrite(existing.schoolId, sectionId, context, 'sectionAttendance.update', scope);
    await assertSectionOpen(this.dynamoDBClient, context, existing.schoolId, sectionId, 'sectionAttendance.update');

    assertExcusedOnLateOnly(updateDto.status ?? existing.status, updateDto.excused);
    const excused = excusedAfter(updateDto.status ?? existing.status, updateDto.excused, existing.excused);

    const dayFields = updateDto.status !== undefined || updateDto.notes !== undefined || updateDto.excuseReason !== undefined || updateDto.excused !== undefined;
    if (dayFields && await this.dayStateOn(context)) {
      const other = (['checkInTime', 'checkOutTime', 'durationMinutes', 'parentNotified', 'parentNotifiedAt'] as const).filter((k) => updateDto[k] !== undefined);
      if (other.length) {
        throw new BadRequestException({
          code: 'ATTENDANCE_PATCH_MIXED',
          message: 'Change the mark (status, note, reason) and the other fields in separate requests.',
          meta: { fields: other },
        });
      }
      const [outcome] = await this.writeDay(client, context, {
        schoolId: existing.schoolId, sectionId, date, academicYearId: existing.academicYearId, mutationId: updateDto.mutationId,
        rows: [{
          studentId, op: 'set',
          status: updateDto.status ?? existing.status,
          reason: updateDto.excuseReason ?? existing.reason,
          note: updateDto.notes ?? existing.note,
          excused: updateDto.excused,
          checkInTime: existing.checkInTime,
          expectedVersion: updateDto.expectedVersion ?? 'any',
        }],
      });
      throwUnlessSaved(outcome);
      await this.refreshTaken(client, context, existing.schoolId, sectionId, date);
      return this.savedMark(client, context, date, sectionId, studentId);
    }

    const now = new Date().toISOString();

    // Build dynamic update expression
    const setParts: string[] = ['updatedAt = :updatedAt', 'updatedBy = :updatedBy'];
    const values: Record<string, any> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
    };
    const names: Record<string, string> = {};

    if (updateDto.status !== undefined) {
      setParts.push('#status = :status');
      values[':status'] = updateDto.status;
      names['#status'] = 'status';

      // Re-derive Ed-Fi descriptors when status changes
      const edfi = populateEdFiDescriptors(updateDto.status, updateDto.excuseReason ?? existing.reason, excused);
      setParts.push('attendanceEventCategory = :aec', 'educationalEnvironment = :ee', 'attendanceEventReason = :aer');
      values[':aec'] = edfi.attendanceEventCategory;
      values[':ee'] = edfi.educationalEnvironment;
      values[':aer'] = edfi.attendanceEventReason || null;
    }
    if (updateDto.checkInTime !== undefined) {
      setParts.push('checkInTime = :checkInTime');
      values[':checkInTime'] = updateDto.checkInTime;
    }
    if (updateDto.checkOutTime !== undefined) {
      setParts.push('checkOutTime = :checkOutTime');
      values[':checkOutTime'] = updateDto.checkOutTime;
    }
    if (updateDto.notes !== undefined) {
      setParts.push('note = :note');
      values[':note'] = updateDto.notes;
    }
    if (updateDto.excuseReason !== undefined) {
      setParts.push('reason = :reason');
      values[':reason'] = updateDto.excuseReason;
      // If status wasn't changed but excuseReason was, update category descriptor
      if (updateDto.status === undefined) {
        const edfi = populateEdFiDescriptors(existing.status, updateDto.excuseReason, excused);
        setParts.push('attendanceEventCategory = :aec', 'attendanceEventReason = :aer');
        values[':aec'] = edfi.attendanceEventCategory;
        values[':aer'] = edfi.attendanceEventReason || null;
      }
    }
    // The flag alone moves the reason in or out of the Ed-Fi event reason.
    if (updateDto.excused !== undefined && updateDto.status === undefined && updateDto.excuseReason === undefined) {
      setParts.push('attendanceEventReason = :aer');
      values[':aer'] = populateEdFiDescriptors(existing.status, existing.reason, excused).attendanceEventReason || null;
    }
    if (excused && updateDto.excused !== undefined) {
      setParts.push('excused = :excused');
      values[':excused'] = true;
    }
    if (updateDto.durationMinutes !== undefined) {
      setParts.push('sectionAttendanceDuration = :duration');
      values[':duration'] = updateDto.durationMinutes;
    }
    if (updateDto.parentNotified !== undefined) {
      setParts.push('parentNotified = :parentNotified');
      values[':parentNotified'] = updateDto.parentNotified;
    }
    if (updateDto.parentNotifiedAt !== undefined) {
      setParts.push('parentNotifiedAt = :parentNotifiedAt');
      values[':parentNotifiedAt'] = updateDto.parentNotifiedAt;
    }

    // Optimistic locking
    setParts.push('#version = #version + :inc');
    values[':inc'] = 1;
    names['#version'] = 'version';

    const expectedVersion = updateDto.expectedVersion ?? existing.version;
    values[':expectedVersion'] = expectedVersion;

    const updateExpr = `SET ${setParts.join(', ')}${existing.excused && !excused ? ' REMOVE excused' : ''}`;
    const conditionExpr = '#version = :expectedVersion';

    try {
      await this.audit.update(
        client,
        context,
        existing.entityKey,
        updateExpr,
        values,
        conditionExpr,
        names,
        markEvent(existing.schoolId, existing.entityKey, existing, {
          status: updateDto.status ?? existing.status,
          reason: updateDto.excuseReason ?? existing.reason,
          note: updateDto.notes ?? existing.note,
          excused,
        }),
      );
    } catch (error: any) {
      if (error.name === 'ConditionalCheckFailedException') {
        throw new ConflictException({
          code: 'ATTENDANCE_VERSION_CONFLICT',
          message: 'This mark changed since you loaded it. Refresh and try again.',
          meta: { studentId, currentVersion: (await this.dynamoDBClient.getItem<SectionAttendance>(client, context.tenantId, existing.entityKey, true))?.version ?? 0 },
        });
      }
      throw error;
    }

    // Return updated entity
    const updated = await this.dynamoDBClient.getItem<SectionAttendance>(
      client,
      context.tenantId,
      EntityKeyBuilder.sectionAttendance(date, sectionId, studentId),
    );

    await this.refreshTaken(client, context, existing.schoolId, sectionId, date);
    // Re-derive school attendance after a mark change (fire-and-forget). Times
    // and notified flags do not touch the day; deriving then would also drop a
    // valid day-state on a tenant on the day-state path (#1661).
    if (dayFields) {
      this.derivationService.deriveSchoolAttendance(
        context.tenantId, studentId, existing.schoolId,
        date, context.jwtToken, context.userId,
      ).catch(err => this.logger.error('Failed to derive school attendance after update', err));
    }

    return sectionAttendanceEntityToDto(updated || existing);
  }

  /**
   * ACAD-4.B05 (#1252.6): clear one student's saved mark for a date. The
   * record is deleted with its academic audit row in one transaction (ADR-07);
   * a record changed since it was read, or a classroom closed meanwhile (under
   * the 3.B10 lock), refuses the delete inside that transaction.
   */
  async clearSectionAttendance(
    date: string,
    sectionId: string,
    studentId: string,
    schoolId: string,
    context: RequestContext,
    opts: { expectedVersion?: number; mutationId?: string } = {},
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const key = EntityKeyBuilder.sectionAttendance(date, sectionId, studentId);
    const existing = await this.dynamoDBClient.getItem<SectionAttendance>(client, context.tenantId, key);
    if (!existing || existing.schoolId !== schoolId) {
      throw new NotFoundException({ code: 'SECTION_ATTENDANCE_NOT_FOUND', message: 'Section attendance record not found' });
    }

    const scope = await coverScope(
      this.dataScopeService, await this.dataScopeService.resolveScope(context.userId, schoolId, context), schoolId, sectionId, context, date);
    const [{ scope: register }] = await this.registerScopes(client, context, schoolId, sectionId, [{ date, scope, studentIds: [studentId] }]);
    if (!this.dataScopeService.isStudentInScope(register, studentId)) {
      throw new ForbiddenException('You do not have access to update this attendance record');
    }
    await this.dataScopeService.checkSectionWrite(schoolId, sectionId, context, 'sectionAttendance.clear', scope);
    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sectionAttendance.clear');

    if (await this.dayStateOn(context)) {
      const [outcome] = await this.writeDay(client, context, {
        schoolId, sectionId, date, academicYearId: existing.academicYearId, mutationId: opts.mutationId,
        rows: [{ studentId, op: 'clear', expectedVersion: opts.expectedVersion ?? 'any' }],
      });
      if (outcome.result === 'unchanged') {
        throw new NotFoundException({ code: 'SECTION_ATTENDANCE_NOT_FOUND', message: 'Section attendance record not found' });
      }
      throwUnlessSaved(outcome);
      await this.refreshTaken(client, context, schoolId, sectionId, date);
      this.logger.log(`Section attendance cleared: date=${date} sectionId=${sectionId} studentId=${studentId}`);
      return;
    }

    if (opts.expectedVersion !== undefined && opts.expectedVersion !== (existing.version ?? 0)) {
      throw new ConflictException({
        code: 'ATTENDANCE_VERSION_CONFLICT',
        message: 'This mark changed since you loaded it. Refresh and try again.',
        meta: { studentId, currentVersion: existing.version ?? 0 },
      });
    }
    const table = this.dynamoDBClient.getTableName();
    const lock = await sectionLockEnforced(context.tenantId);
    const items = [
      {
        Delete: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: key },
          ConditionExpression: existing.version === undefined ? 'attribute_exists(entityKey) AND attribute_not_exists(#version)' : '#version = :version',
          ExpressionAttributeNames: { '#version': 'version' },
          ...(existing.version !== undefined && { ExpressionAttributeValues: { ':version': existing.version } }),
        },
      },
      ...(lock ? [{
        ConditionCheck: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId) },
          ConditionExpression: SECTION_OPEN.condition,
          ExpressionAttributeNames: { ...SECTION_OPEN.names },
          ExpressionAttributeValues: { ...SECTION_OPEN.values },
        },
      }] : []),
    ];
    try {
      await this.audit.commit(client, context, items, [{
        schoolId,
        action: 'SECTION_ATTENDANCE_CLEARED',
        target: { type: 'StudentSectionAttendanceEvent', id: key },
        // The whole deleted record, without its table and index keys, so the audit row can restore it.
        before: {
          ...Object.fromEntries(Object.entries(existing).filter(([k]) => k !== 'tenantId' && k !== 'entityKey' && !/^gsi\d+(pk|sk)$/.test(k))),
          sectionId, studentId, date, status: existing.status,
          ...(existing.reason && { excuseReason: existing.reason }),
          ...(existing.note && { notes: existing.note }),
        },
      }]);
    } catch (error) {
      const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      const reasons = cancelled?.name === 'TransactionCanceledException' ? cancelled.CancellationReasons ?? [] : [];
      if (reasons[1]?.Code === 'ConditionalCheckFailed' && lock) {
        throw new ConflictException({ code: 'SECTION_CLOSED', message: 'This classroom is closed; reopen it to make changes.', meta: { sectionId } });
      }
      if (reasons[0]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({ code: 'ATTENDANCE_VERSION_CONFLICT', message: 'This mark changed since you loaded it. Refresh and try again.', meta: { studentId } });
      }
      throw error;
    }

    await this.refreshTaken(client, context, schoolId, sectionId, date);
    this.logger.log(`Section attendance cleared: date=${date} sectionId=${sectionId} studentId=${studentId}`);
    this.derivationService.deriveSchoolAttendance(
      context.tenantId, studentId, schoolId, date, context.jwtToken, context.userId,
    ).catch(err => this.logger.error('Failed to derive school attendance after clear', err));
  }

  // ============================================================================
  // STUDENT SECTION ATTENDANCE HISTORY
  // ============================================================================

  async getStudentSectionAttendance(
    studentId: string,
    context: RequestContext,
    sectionId?: string,
    startDate?: string,
    endDate?: string,
    schoolId?: string,
  ): Promise<SectionAttendanceResponseDto[]> {
    this.logger.debug(`getStudentSectionAttendance: entry, studentId=${studentId}, sectionId=${sectionId || 'all'}, startDate=${startDate || 'none'}, endDate=${endDate || 'none'}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Row-level security, always: without a schoolId the student's own school is the scope.
    let school = schoolId || undefined;
    if (!school) {
      const student = await this.dynamoDBClient.getItem<{ primarySchoolId?: string }>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      school = student?.primarySchoolId || undefined;
      if (!school) return [];
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, school, context);
    if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
      return [];
    }

    // Use GSI2 for student-centric query
    const gsi2pk = GSIKeyBuilder.attendanceStudent(context.tenantId, studentId);
    let items: SectionAttendance[];

    if (startDate && endDate) {
      const skStart = sectionId
        ? `SEC_ATTEND#${startDate}#${sectionId}`
        : `SEC_ATTEND#${startDate}`;
      const skEnd = sectionId
        ? `SEC_ATTEND#${endDate}\uffff`
        : `SEC_ATTEND#${endDate}\uffff`;

      items = await this.dynamoDBClient.queryGSI2Range<SectionAttendance>(
        client, gsi2pk, skStart, skEnd, 1000,
      );
    } else {
      const skPrefix = sectionId ? `SEC_ATTEND#` : `SEC_ATTEND#`;
      const result = await this.dynamoDBClient.queryGSI2<SectionAttendance>(
        client, gsi2pk, skPrefix, 'begins_with', 1000,
      );
      items = result.items;
    }

    // Filter by sectionId if provided and using range query (which may include other sections)
    if (sectionId) {
      items = items.filter(item => item.sectionId === sectionId);
    }
    // The scope was checked at one school, so only that school's records go back.
    if (context.role !== 'TenantAdmin') {
      items = items.filter(item => item.schoolId === school);
    }

    this.logger.debug(`getStudentSectionAttendance: returning ${items.length} records`);
    return items.map(entity => forScope(scope, sectionAttendanceEntityToDto(entity)));
  }

  // ============================================================================
  // QR SCAN STATION (#1934)
  // ============================================================================

  /**
   * #1934 — a scan station's queued scans. Behind `acadQrScan`, and only
   * through the day-state writer (`acadDayState`), the one write path for a
   * roll-call mark. Each scan marks the student present in their register
   * classroom(s) for the day; a mark already there is kept. One result per
   * scan, in order; a scan refused for its own reason carries `code`.
   */
  async recordScans(dto: AttendanceScanBatchDto, context: RequestContext): Promise<AttendanceScanBatchResponseDto> {
    if (!(await academicFlagOn('acadQrScan', context.tenantId))) {
      throw new NotFoundException({ code: 'ATTENDANCE_SCAN_OFF', message: 'Scan attendance is not turned on for this school.' });
    }
    return this.markScans(dto, context);
  }

  /**
   * The scan path without its own flag, shared with attendance devices
   * (`acadDevices`): a card, enrolment number or QR read becomes the same
   * present mark, through the same writer, with the same replay rules.
   */
  async markScans(dto: AttendanceScanBatchDto, context: RequestContext): Promise<AttendanceScanBatchResponseDto> {
    if (!(await this.dayStateOn(context))) {
      throw new ConflictException({ code: 'ATTENDANCE_SCAN_NEEDS_DAY_STATE', message: 'Scan attendance needs the daily attendance protocol turned on first.' });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, dto.schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // A station clock running ahead must not mark tomorrow; past days stay open so offline queues still drain.
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null) ?? null);
    const weeks = new Map<string, { week: number[] | null } | { code: string }>();
    for (const date of new Set(dto.scans.map((s) => s.date))) {
      if (date > today) {
        weeks.set(date, { code: 'ATTENDANCE_SCAN_FUTURE_DATE' });
        continue;
      }
      try {
        weeks.set(date, { week: await this.validateInstructionalDay(dto.schoolId, date, context) });
      } catch (error) {
        // A date the calendar refuses is that scan's answer; anything else (an outage) fails the batch so the station retries.
        if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
        const code = (error.getResponse() as { code?: string })?.code;
        weeks.set(date, { code: code ?? 'ATTENDANCE_SCAN_NOT_A_SCHOOL_DAY' });
      }
    }

    const results: AttendanceScanResultDto[] = [];
    for (const scan of dto.scans) {
      const studentId = parseStudentCardCode(scan.code);
      if (!studentId) {
        results.push({ mutationId: scan.mutationId, code: 'ATTENDANCE_SCAN_CODE_INVALID', marks: [] });
        continue;
      }
      const day = weeks.get(scan.date)!;
      if ('code' in day) {
        results.push({ mutationId: scan.mutationId, studentId, code: day.code, marks: [] });
        continue;
      }
      const inScope = this.dataScopeService.isStudentInScope(scope, studentId);
      let targets = scanTargets(await this.studentSectionsOn(client, context, dto.schoolId, studentId, scan.date), scan.date, day.week);
      if (!inScope) {
        // A scan queued before the student left still reaches the teacher's own register for that day.
        targets = targets.filter((s) => teachesClass(scope, s.sectionId) && taughtOn(scope, s, scan.date));
        if (targets.length === 0) {
          results.push({ mutationId: scan.mutationId, studentId, code: 'ATTENDANCE_SCAN_OUT_OF_SCOPE', marks: [] });
          continue;
        }
      }
      if (targets.length === 0) {
        results.push({ mutationId: scan.mutationId, studentId, code: 'ATTENDANCE_SCAN_NO_REGISTER_CLASSROOM', marks: [] });
        continue;
      }
      const marks: AttendanceScanResultDto['marks'] = [];
      for (const section of targets) {
        marks.push(await this.recordScanMark(client, context, dto.schoolId, section, studentId, scan, scope));
      }
      results.push({ mutationId: scan.mutationId, studentId, marks });
    }
    return { schoolId: dto.schoolId, results };
  }

  private async recordScanMark(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    section: CourseSection,
    studentId: string,
    scan: AttendanceScanBatchDto['scans'][number],
    scope: Awaited<ReturnType<DataScopeService['resolveScope']>>,
  ): Promise<AttendanceScanResultDto['marks'][number]> {
    const sectionId = section.sectionId;
    try {
      await this.dataScopeService.checkSectionWrite(schoolId, sectionId, context, 'sectionAttendance.scan', scope);
    } catch (error) {
      if (error instanceof ForbiddenException) return { sectionId, result: 'refused', code: 'ATTENDANCE_SCAN_OUT_OF_SCOPE' };
      throw error;
    }
    try {
      const academicYearId = await this.attendanceYear(section, undefined, schoolId, scan.date, context);
      const names = await this.resolveStudentNames(client, context.tenantId, [studentId]);
      const [outcome] = await this.writeDay(client, context, {
        schoolId, sectionId, date: scan.date, academicYearId,
        mutationId: scanMutationId(scan.mutationId, sectionId),
        recordedContext: this.recordedContext(section, schoolId, scan.date, context),
        rows: [{
          studentId, op: 'set', status: 'present', checkInTime: scan.checkInTime,
          studentName: names.get(studentId), expectedVersion: 'any', source: 'scan',
        }],
      });
      if (outcome.result === 'created') await this.refreshTaken(client, context, schoolId, sectionId, scan.date);
      return {
        sectionId,
        result: outcome.result,
        ...('code' in outcome && { code: outcome.code }),
        ...(outcome.replayed && { replayed: true }),
      };
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
      const code = (error.getResponse() as { code?: string })?.code;
      return { sectionId, result: 'failed', code: code ?? 'ATTENDANCE_WRITE_FAILED' };
    }
  }

  /** The student's live classrooms in the school whose membership covers the date (any year). */
  private async studentSectionsOn(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    studentId: string,
    date: string,
  ): Promise<CourseSection[]> {
    // gsi2pk is the bare student id, shared across tenants: filter by tenant (CORE-1.B07).
    const memberships = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
        'tenantId = :tenantId AND schoolId = :schoolId',
        { ':tenantId': context.tenantId, ':schoolId': schoolId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const sections = await Promise.all(membershipsOn(memberships, context.tenantId, schoolId, date)
      .map((m) => this.loadSection(client, context.tenantId, schoolId, m.sectionId)));
    return sections.filter((s): s is CourseSection => !!s);
  }

  // ============================================================================
  // HELPERS
  // ============================================================================

  /** The date check; with `acadDayState` on, a failed calendar read refuses (#1667). Answers the school week. */
  private async validateInstructionalDay(
    schoolId: string,
    date: string,
    context: RequestContext,
  ): Promise<number[] | null> {
    const failClosed = await this.dayStateOn(context);
    return assertAttendanceDate(date, identityAttendanceDateReads(this.identityClient, schoolId, date, context,
      (what, err) => this.logger.warn(`Attendance date check: ${what} unavailable for ${date}${failClosed ? '' : ', allowing'}: ${(err as Error)?.message}`)),
    new Date(), { failClosed });
  }

  /**
   * #1664 / #1667, with `acadDayState` on: a new roll-call mark only for a
   * classroom that is live, open and meets on the date by the timetable then
   * in effect. Corrections of an existing mark are not refused here.
   */
  private async assertTakesRollCall(context: RequestContext, section: CourseSection, date: string, week: number[] | null): Promise<void> {
    if (!(await this.dayStateOn(context))) return;
    const block = attendanceWriteBlock(section, date, week);
    if (!block) return;
    const meta = { sectionId: section.sectionId, date };
    if (block === 'ATTENDANCE_SECTION_NOT_MEETING') {
      throw new BadRequestException({ code: block, message: `This classroom does not meet on ${date}.`, meta });
    }
    throw new ConflictException({ code: block, message: block === 'SECTION_CLOSED' ? 'This classroom is closed; reopen it to make changes.' : 'This classroom was deleted.', meta });
  }

  /**
   * #1665 — a mark is only for a student on the classroom's roster on the
   * attendance date (the same as-of roster the roll call shows), so a stale
   * or truncated client roster cannot write marks for students who were not
   * there. Refused before any write.
   */
  /** Refuses a roll call that holds a student the caller may not mark on the date, saying why. */
  private async assertMayMark(
    client: DynamoDBDocumentClient, context: RequestContext, scope: DataScope, schoolId: string, sectionId: string, date: string, studentIds: string[],
  ): Promise<void> {
    const [register] = await this.registerScopes(client, context, schoolId, sectionId, [{ date, scope, studentIds }]);
    const refused = [...new Set(studentIds)].filter((id) => !this.dataScopeService.isStudentInScope(register.scope, id));
    if (refused.length === 0) return;
    if (register.taught === false) throw notTaught(date, refused);
    if (register.taught) throw notOnRoster(date, refused, await this.resolveStudentNames(client, context.tenantId, refused));
    throw new ForbiddenException(`You do not have access to record attendance for student ${refused[0]}`);
  }

  /**
   * A classroom's teacher also gets the students on its roll on a date they
   * taught it, so one who has since left, moved or been dropped stays on that
   * day's register. `taught` is unset when the classroom is not theirs or no
   * student was outside their scope, and nothing is read then.
   */
  private async registerScopes(
    client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, sectionId: string,
    days: Array<{ date: string; scope: DataScope; studentIds: string[] }>,
  ): Promise<Array<{ scope: DataScope; taught?: boolean }>> {
    const outside = days.map(({ scope, studentIds }) =>
      teachesClass(scope, sectionId) && studentIds.some((id) => !this.dataScopeService.isStudentInScope(scope, id)));
    if (!outside.includes(true)) return days.map(({ scope }) => ({ scope }));
    const section = await this.loadSection(client, context.tenantId, schoolId, sectionId);
    const rows = section ? await rosterRows(this.dynamoDBClient, client, context.tenantId, schoolId, sectionId) : [];
    return days.map(({ date, scope }, i) => {
      if (!outside[i] || !section) return { scope };
      if (!taughtOn(scope, section, date)) return { scope, taught: false };
      return { scope: { ...scope, studentIds: [...(scope.studentIds ?? []), ...rosterIdsOn(rows, date)] }, taught: true };
    });
  }

  private async assertOnRoster(
    client: any,
    context: RequestContext,
    schoolId: string,
    sectionId: string,
    date: string,
    studentIds: string[],
  ): Promise<void> {
    const missing = await this.offRoster(client, context, schoolId, sectionId, date, studentIds);
    if (missing.length) throw notOnRoster(date, missing);
  }

  /** The given students who were not in the classroom on the date, each once. */
  private async offRoster(
    client: any, context: RequestContext, schoolId: string, sectionId: string, date: string, studentIds: string[],
  ): Promise<string[]> {
    const roster = await rosterOn(this.dynamoDBClient, client, context.tenantId, schoolId, sectionId, date);
    return [...new Set(studentIds)].filter((id) => !roster.has(id));
  }

  /**
   * Batch-resolve student names with in-memory TTL cache
   */
  private async resolveStudentNames(
    client: any,
    tenantId: string,
    studentIds: string[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const now = Date.now();
    const uncachedIds: string[] = [];

    for (const id of studentIds) {
      const cacheKey = `${tenantId}#${id}`;
      const cached = this.studentNameCache.get(cacheKey);
      if (cached && now - cached.cachedAt < STUDENT_NAME_CACHE_TTL_MS) {
        result.set(id, cached.name);
      } else {
        uncachedIds.push(id);
      }
    }

    this.logger.debug(`resolveStudentNames: ${result.size} cache hits, ${uncachedIds.length} cache misses out of ${studentIds.length} requested`);
    if (uncachedIds.length === 0) return result;

    try {
      const keys = uncachedIds.map(id => ({
        tenantId,
        entityKey: EntityKeyBuilder.student(id),
      }));
      const students = await this.dynamoDBClient.batchGetItems<Student>(client, keys);

      for (const student of students) {
        const name = [student.firstName, student.lastName].filter(Boolean).join(' ');
        if (name) {
          result.set(student.studentId, name);
          this.studentNameCache.set(`${tenantId}#${student.studentId}`, { name, cachedAt: now });
        }
      }
      this.logger.debug(`resolveStudentNames: resolved ${students.length} names from DB`);
    } catch (error) {
      this.logger.warn(`Batch student name resolution failed: ${error}`);
    }

    return result;
  }

  /**
   * #1722: the day's teacher, periods and bell for new marks. Lazy (looked up
   * only when a save creates a mark, once per request) and best effort: capped
   * at RECORDED_CONTEXT_MS, after which the mark is saved without it.
   */
  private recordedContext(section: CourseSection | null, schoolId: string, date: string, context: RequestContext): () => Promise<RecordedContext | undefined> {
    let pending: Promise<RecordedContext | undefined> | undefined;
    return () => (pending ??= withTimeout(this.lookupRecordedContext(section, schoolId, date, context), RECORDED_CONTEXT_MS)
      .catch((err) => {
        this.logger.warn(`recordedContext: unavailable for ${date} (${(err as Error)?.message})`);
        return undefined;
      }));
  }

  private async lookupRecordedContext(section: CourseSection | null, schoolId: string, date: string, context: RequestContext): Promise<RecordedContext | undefined> {
    if (!section) return undefined;
    const [config, shiftDay] = await Promise.all([
      this.identityClient.getSchoolConfiguration(schoolId, context).catch(() => null),
      this.identityClient.getShiftDay(schoolId, date, context).catch(() => null),
    ]);
    const teacherId = staffOnDate(section, date).find((s) => s.classroomPosition === 'TeacherOfRecord')?.staffId;
    let teacherName: string | undefined;
    if (teacherId && teacherId !== section.primaryTeacherId) {
      const staff = await this.identityClient.getStaff(teacherId, context).catch(() => null);
      teacherName = [staff?.firstName, staff?.lastSurname].filter(Boolean).join(' ') || undefined;
    }
    return recordedContextFor(section, date, config?.schoolDays ?? null, shiftDay, () => teacherName);
  }

  private async loadSection(
    client: any,
    tenantId: string,
    schoolId: string,
    sectionId: string,
  ): Promise<CourseSection | null> {
    return this.dynamoDBClient.getItem<CourseSection>(client, tenantId, EntityKeyBuilder.section(schoolId, sectionId));
  }

  private async attendanceYear(
    section: CourseSection | null,
    clientYearId: string | undefined,
    schoolId: string,
    date: string,
    context: RequestContext,
  ): Promise<string | undefined> {
    return resolveAttendanceYear(section, clientYearId, date, async (yearId) => {
      const cacheKey = `${context.tenantId}:${schoolId}:${yearId}`;
      const cached = this.yearCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < CALENDAR_CACHE_TTL_MS) return cached.data;
      try {
        const year = await this.identityClient.getAcademicYear(schoolId, yearId, context);
        const data = year ? { yearId: year.yearId, startDate: year.startDate, endDate: year.endDate } : null;
        this.yearCache.set(cacheKey, { data, cachedAt: Date.now() });
        return data;
      } catch (error: any) {
        this.logger.warn(`Academic year read failed for ${yearId}, skipping the date check: ${error.message}`);
        throw error;
      }
    });
  }

  /** #1666: the classroom's taken marker, recomputed from its saved marks; a failure is logged, never the save's. */
  private async refreshTaken(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, sectionId: string, date: string): Promise<void> {
    await refreshAttendanceTaken(this.dynamoDBClient, client, { tenantId: context.tenantId, userId: context.userId, schoolId, sectionId, date })
      .catch((err) => this.logger.error(`Failed to refresh the attendance-taken marker for ${sectionId} on ${date}`, err));
  }
}

/** #1721: a roll call goes only to a live classroom: one that exists, is not deleted and has a course. */
export function assertSectionTakesAttendance(section: CourseSection | null, sectionId: string): asserts section is CourseSection {
  // A legacy courseless homeroom still takes its roll call; only a missing or deleted classroom is refused.
  if (!section) {
    throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: 'This classroom does not exist.', meta: { sectionId } });
  }
  if (section.isActive === false || (section.isActive as unknown) === 'false') {
    throw new ConflictException({ code: 'SECTION_DELETED', message: 'This classroom was deleted; attendance cannot be taken in it.', meta: { sectionId } });
  }
}
