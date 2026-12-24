/**
 * ATT-S1.02 (#1658) — a section attendance save that commits atomically with
 * the student's day-state (#1657), its audit row and its idempotency record.
 *
 * Each row is one transaction: the section mark (create if absent, else
 * conditioned on the version the client loaded), the day-state conditioned on
 * the version read here, condition checks that the classroom is live and open
 * and that the roster row read here is unchanged, and the mutation record that
 * makes a retried save replay its first outcome. A lost race on any of them
 * re-reads and re-applies, a bounded number of times.
 *
 * The roll-call routes use it when `acadDayState` is on for the tenant
 * (#1659). Calendar, year, scope and roster checks that need Identity or the
 * whole batch are the caller's, before this runs. A student-day with marks
 * but no day-state yet is seeded from those marks (`seedDayState`).
 */
import type { SectionAttendanceRecordedContext } from '@aibrains/shared-types';
import { createHash } from 'crypto';
import { ConflictException, Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { v4 as uuid } from 'uuid';
import type { AttendancePolicy } from '@aibrains/shared-types';
import type { AcademicAuditEvent } from '@app/common-utils';
import { EntityKeyBuilder, GSIKeyBuilder, type AttendanceStatus, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { createSectionAttendanceEntity, type SectionAttendance } from '../common/entities/section-attendance.entity';
import { sectionEnrollmentKey, type SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { populateEdFiDescriptors } from '../common/mappers/edfi-attendance-descriptors';
import { SECTION_OPEN } from '../common/section-state';
import type { AcademicAuditService } from '../common/services/academic-audit.service';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { associationCoversDate } from '../sections/roster-as-of';
import { excusedAfter } from '../section-attendance/excused-late';
import { markEvent } from '../section-attendance/mark-event';
import { queryEveryPage, decodeKey } from '@app/common-utils';
import { applySectionMutation, DayStateKeys, seedDayState, type DayState } from './day-state';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export const MAX_ATTEMPTS = 5;
/** How many rows of one save are read and planned at once. Their commits go one at a time (`serialized`). */
export const WRITE_LANES = 8;
/** First backoff after a transient cancellation; doubles per attempt, with full jitter. */
export const BACKOFF_MS = 15;
/** How long a save's record answers its retries: long enough for an offline device to come back. */
export const MUTATION_RECORD_DAYS = 30;

export interface DayWriteRow {
  studentId: string;
  op: 'set' | 'clear';
  status?: string;
  reason?: string;
  note?: string;
  checkInTime?: string;
  /** #2554: on a late mark; omitted keeps what the mark has. */
  excused?: boolean;
  /** Denormalized for lists; not part of what makes two saves the same. */
  studentName?: string;
  /**
   * The mark's version the client loaded; absent or 0 means the client saw no
   * mark. `'any'` is a client that sends no version: last write wins, as
   * before versions were carried.
   */
  expectedVersion?: number | 'any';
  /**
   * #1934: `scan` for a scan station's mark. A scan never changes a mark that
   * is already there (a person's mark, or an earlier scan with its time);
   * a person's save over a scanned mark removes `source`.
   */
  source?: 'scan';
}

export interface DayWriteRequest {
  schoolId: string;
  sectionId: string;
  date: string;
  academicYearId?: string;
  /** Resolved by the caller; an unresolved policy is refused (`requirePolicy`). */
  policy: AttendancePolicy;
  /** One per deliberate Save, reused by the client on every retry of it. */
  mutationId: string;
  rows: DayWriteRow[];
  /** #1722: stamped on marks this request creates; called only when one is created. */
  recordedContext?: () => Promise<SectionAttendanceRecordedContext | undefined>;
}

export type RowOutcome =
  | { studentId: string; result: 'created' | 'updated' | 'cleared' | 'unchanged'; version: number; ownerSectionId?: string }
  | { studentId: string; result: 'conflict'; code: 'ATTENDANCE_VERSION_CONFLICT'; currentVersion: number }
  | { studentId: string; result: 'refused'; code: 'SECTION_NOT_FOUND' | 'SECTION_DELETED' | 'SECTION_CLOSED' | 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' }
  | { studentId: string; result: 'refused'; code: 'IDEMPOTENCY_CONFLICT' }
  | { studentId: string; result: 'failed'; code: string };

export type ReplayableOutcome = RowOutcome & { replayed?: true };

interface MutationRecord {
  tenantId: string;
  entityKey: string;
  entityType: 'ATTEND_MUTATION';
  payloadHash: string;
  outcome: RowOutcome;
  createdAt: string;
  ttl: number;
}

const mutationKey = (mutationId: string, studentId: string) => `ATTEND_MUTATION#${mutationId}#${studentId}`;

/** What makes two calls the same save: the classroom, the day and this row's intent. */
export function payloadHash(req: Pick<DayWriteRequest, 'schoolId' | 'sectionId' | 'date'>, row: DayWriteRow): string {
  const canonical = JSON.stringify([
    req.schoolId, req.sectionId, req.date, row.studentId, row.op,
    row.status ?? null, row.reason?.trim() || null, row.note ?? null, row.expectedVersion ?? 0, row.checkInTime ?? null,
    // Appended only for a scan, so the hash of every other save (and its stored mutation record) is unchanged.
    ...(row.source ? [row.source] : []),
    ...(row.excused !== undefined ? [{ excused: row.excused }] : []),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

const sameMark = (a: Pick<SectionAttendance, 'status' | 'reason' | 'note' | 'checkInTime' | 'excused'>, row: DayWriteRow) =>
  (a.excused === true) === excusedAfter(row.status!, row.excused, a.excused)
  && a.status === row.status && (a.reason || null) === (row.reason?.trim() || null) && (a.note || null) === (row.note || null)
  && (a.checkInTime || null) === (row.checkInTime || null);

type DdbError = { name?: string; CancellationReasons?: Array<{ Code?: string }> };

function cancelledOnCondition(error: unknown): boolean {
  const e = error as DdbError;
  return e?.name === 'TransactionCanceledException' && (e.CancellationReasons ?? []).some((r) => r?.Code === 'ConditionalCheckFailed');
}

const TRANSIENT_REASONS = new Set(['TransactionConflict', 'ThrottlingError', 'ProvisionedThroughputExceeded']);
const TRANSIENT_ERRORS = new Set([
  'TransactionConflictException', 'TransactionInProgressException', 'ThrottlingException',
  'ProvisionedThroughputExceededException', 'RequestLimitExceeded', 'InternalServerError',
]);

/**
 * #1806: a transaction that lost to another one in flight on any of its items
 * (`TransactionConflict`) or was throttled. Nothing was written, so it is
 * re-planned and sent again.
 */
export function transientCancellation(error: unknown): boolean {
  const e = error as DdbError;
  if (e?.name === 'TransactionCanceledException') return (e.CancellationReasons ?? []).some((r) => TRANSIENT_REASONS.has(r?.Code ?? ''));
  return TRANSIENT_ERRORS.has(e?.name ?? '');
}

const reasonsOf = (error: unknown) => {
  const e = error as DdbError & { message?: string };
  return `${e?.name ?? 'Error'}${e?.CancellationReasons ? ` [${e.CancellationReasons.map((r) => r?.Code ?? 'None').join(',')}]` : ''}: ${e?.message ?? ''}`;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs the tasks it is given one after another, in the order they arrive. */
function serialized(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>) => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

export type MarksOf = (client: DynamoDBDocumentClient, tenantId: string, schoolId: string, studentId: string, date: string) => Promise<SectionAttendance[]>;

/** Every section mark of one student on one date, from the student's GSI2 partition. */
export function gsiMarksOf(ddb: DynamoDBClientService): MarksOf {
  return (client, tenantId, schoolId, studentId, date) => queryEveryPage<SectionAttendance>(async (startKey, limit) => {
    const page = await ddb.queryGSI<SectionAttendance>(
      client, 'GSI2', GSIKeyBuilder.attendanceStudent(tenantId, studentId), `SEC_ATTEND#${date}#`, 'begins_with',
      'schoolId = :schoolId', { ':schoolId': schoolId }, undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  });
}

export class AttendanceDayWriter {
  private readonly logger = new Logger(AttendanceDayWriter.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly marksOf: MarksOf = gsiMarksOf(ddb),
  ) {}

  /**
   * One outcome per row. A single row's error is thrown; in a batch it becomes
   * that row's `failed` outcome, so rows already saved are never reported as
   * unsaved and a retry with the same mutationId replays them.
   */
  async write(client: DynamoDBDocumentClient, context: RequestContext, req: DayWriteRequest): Promise<ReplayableOutcome[]> {
    const outcomes: ReplayableOutcome[] = new Array(req.rows.length);
    let next = 0;
    // #1806: every row's transaction checks the same classroom item, and DynamoDB cancels a
    // transaction that touches an item another one has in flight (TransactionConflict). So rows
    // are read and planned a few at a time, and committed one at a time.
    const commit = serialized();
    const lane = async () => {
      while (next < req.rows.length) {
        const i = next++;
        const row = req.rows[i];
        try {
          outcomes[i] = await this.writeRow(client, context, req, row, commit);
        } catch (error) {
          if (req.rows.length === 1) throw error;
          const code = (error as { response?: { code?: unknown } })?.response?.code;
          this.logger.warn(`write: row failed, section=${req.sectionId} date=${req.date} mutation=${req.mutationId} student=${row.studentId}: ${reasonsOf(error)}`);
          outcomes[i] = { studentId: row.studentId, result: 'failed', code: typeof code === 'string' ? code : 'ATTENDANCE_WRITE_FAILED' };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(WRITE_LANES, req.rows.length) }, lane));
    return outcomes;
  }

  private async writeRow(
    client: DynamoDBDocumentClient, context: RequestContext, req: DayWriteRequest, row: DayWriteRow,
    commit: <T>(task: () => Promise<T>) => Promise<T> = (task) => task(),
  ): Promise<ReplayableOutcome> {
    const hash = payloadHash(req, row);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const plan = await this.plan(client, context, req, row, hash);
      if ('replay' in plan) return plan.replay;
      try {
        await commit(async () => {
          if (plan.alwaysAudit) {
            await this.audit.commit(client, context, plan.items, plan.events);
          } else {
            await this.audit.transact(client, context, plan.items, plan.events);
          }
        });
        return plan.outcome;
      } catch (error) {
        if (cancelledOnCondition(error)) continue;
        if (!transientCancellation(error)) throw error;
        this.logger.warn(`writeRow: transient cancellation, attempt ${attempt + 1}/${MAX_ATTEMPTS}, student=${row.studentId}: ${reasonsOf(error)}`);
        await sleep(Math.random() * BACKOFF_MS * 2 ** attempt);
      }
    }
    throw new ConflictException({
      code: 'ATTENDANCE_CONTENDED',
      message: 'Other saves for this student landed at the same time. Retry.',
      meta: { studentId: row.studentId, date: req.date },
    });
  }

  /** Reads what the row depends on, strongly consistent, and decides the outcome and the items that commit it. */
  private async plan(
    client: DynamoDBDocumentClient, context: RequestContext, req: DayWriteRequest, row: DayWriteRow, hash: string,
  ): Promise<{ replay: ReplayableOutcome } | { items: TransactItem[]; events: AcademicAuditEvent[]; outcome: RowOutcome; alwaysAudit?: boolean }> {
    const t = context.tenantId;
    const markKey = EntityKeyBuilder.sectionAttendance(req.date, req.sectionId, row.studentId);
    const sectionKey = EntityKeyBuilder.section(req.schoolId, req.sectionId);
    const enrollKey = sectionEnrollmentKey(req.schoolId, req.sectionId, row.studentId);
    const dayKey = DayStateKeys.entityKey(req.date, row.studentId);
    const [record, mark, section, enrollment, day] = await Promise.all([
      this.ddb.getItem<MutationRecord>(client, t, mutationKey(req.mutationId, row.studentId), true),
      this.ddb.getItem<SectionAttendance>(client, t, markKey, true),
      this.ddb.getItem<CourseSection>(client, t, sectionKey, true),
      this.ddb.getItem<SectionEnrollment>(client, t, enrollKey, true),
      this.ddb.getItem<DayState & { entityKey: string }>(client, t, dayKey, true),
    ]);

    if (record) {
      if (record.payloadHash !== hash) return { replay: { studentId: row.studentId, result: 'refused', code: 'IDEMPOTENCY_CONFLICT' } };
      return { replay: { ...record.outcome, replayed: true } };
    }

    const table = this.ddb.getTableName();
    const now = this.now();
    const remember = (outcome: RowOutcome): TransactItem => ({
      Put: {
        TableName: table,
        Item: {
          tenantId: t, entityKey: mutationKey(req.mutationId, row.studentId), entityType: 'ATTEND_MUTATION', payloadHash: hash, outcome, createdAt: now,
          ttl: Math.floor(Date.parse(now) / 1000) + MUTATION_RECORD_DAYS * 86400,
        },
        ConditionExpression: 'attribute_not_exists(entityKey)',
      },
    });
    // A refusal is the save's outcome too: a retry of it replays the refusal, never a later different result.
    const refuse = (outcome: RowOutcome) => ({ items: [remember(outcome)], events: [], outcome });

    if (!section) return refuse({ studentId: row.studentId, result: 'refused', code: 'SECTION_NOT_FOUND' });
    if (section.isActive === false || (section.isActive as unknown) === 'false') return refuse({ studentId: row.studentId, result: 'refused', code: 'SECTION_DELETED' });
    if (section.status === 'closed') return refuse({ studentId: row.studentId, result: 'refused', code: 'SECTION_CLOSED' });
    if (!enrollment || !associationCoversDate(enrollment as never, req.date)) {
      return refuse({ studentId: row.studentId, result: 'refused', code: 'ATTENDANCE_STUDENT_NOT_ON_ROSTER' });
    }

    const current = mark?.version ?? 0;
    if (row.expectedVersion !== 'any' && (row.expectedVersion ?? 0) !== current) {
      return refuse({ studentId: row.studentId, result: 'conflict', code: 'ATTENDANCE_VERSION_CONFLICT', currentVersion: current });
    }
    if ((row.op === 'clear' && !mark) || (row.op === 'set' && mark && (row.source === 'scan' || sameMark(mark, row)))) {
      return refuse({ studentId: row.studentId, result: 'unchanged', version: current, ownerSectionId: day?.ownerSectionId });
    }

    const excused = row.op === 'set' && excusedAfter(row.status!, row.excused, mark?.excused);
    const edfi = row.op === 'set' ? populateEdFiDescriptors(row.status as AttendanceStatus, row.reason?.trim() || undefined, excused) : undefined;
    const before = day ?? seedDayState(
      { schoolId: req.schoolId, studentId: row.studentId, date: req.date, academicYearId: req.academicYearId },
      req.policy,
      (await this.marksOf(client, t, req.schoolId, row.studentId, req.date)).map((m) => ({
        sectionId: m.sectionId, status: m.status, reason: m.reason, environment: m.educationalEnvironment, createdAt: m.createdAt, version: m.version,
      })),
    );
    const applied = applySectionMutation(before, row.op === 'clear'
      ? { kind: 'clear', sectionId: req.sectionId }
      : { kind: 'set', sectionId: req.sectionId, status: row.status!, reason: row.reason?.trim() || undefined, environment: edfi?.educationalEnvironment, at: now });
    const state = applied.state;

    const items: TransactItem[] = [];
    let outcome: RowOutcome;
    // A mark saved before marks carried a version reads as version 0 and is written as version 1.
    const markVersion = mark && mark.version === undefined
      ? { cond: 'attribute_exists(entityKey) AND (attribute_not_exists(#version) OR #version = :v)' }
      : { cond: '#version = :v' };
    if (row.op === 'clear') {
      items.push({
        Delete: {
          TableName: table, Key: { tenantId: t, entityKey: markKey },
          ConditionExpression: markVersion.cond, ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':v': current },
        },
      });
      outcome = { studentId: row.studentId, result: 'cleared', version: 0, ownerSectionId: state.ownerSectionId };
    } else if (!mark) {
      const recordedContext = await req.recordedContext?.();
      const entity = createSectionAttendanceEntity(t, uuid(), row.studentId, req.schoolId, req.sectionId, req.date, {
        status: row.status!, courseName: section.courseName, academicYearId: req.academicYearId,
        studentName: row.studentName, checkInTime: row.checkInTime, note: row.note, reason: row.reason?.trim() || undefined, ...(excused && { excused }), ...edfi!,
        ...(recordedContext ? { recordedContext } : {}),
        ...(row.source ? { source: row.source } : {}),
        recordedBy: context.userId, createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
      } as never);
      items.push({ Put: { TableName: table, Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } });
      outcome = { studentId: row.studentId, result: 'created', version: 1, ownerSectionId: state.ownerSectionId };
    } else {
      const removed = [...(mark.source ? ['#source'] : []), ...(mark.excused && !excused ? ['excused'] : [])];
      items.push({
        Update: {
          TableName: table,
          Key: { tenantId: t, entityKey: markKey },
          UpdateExpression: 'SET #status = :status, note = :note, reason = :reason, checkInTime = :cit, attendanceEventCategory = :aec, '
            + 'educationalEnvironment = :ee, attendanceEventReason = :aer, updatedAt = :now, updatedBy = :by, #version = :next'
            + (row.studentName ? ', studentName = :name' : '') + (!mark.academicYearId && req.academicYearId ? ', academicYearId = :year' : '')
            + (excused ? ', excused = :excused' : '') + (removed.length ? ` REMOVE ${removed.join(', ')}` : ''),
          ConditionExpression: markVersion.cond,
          ExpressionAttributeNames: { '#status': 'status', '#version': 'version', ...(mark.source && { '#source': 'source' }) },
          ExpressionAttributeValues: {
            ':status': row.status, ':note': row.note ?? null, ':reason': row.reason?.trim() || null,
            ':aec': edfi!.attendanceEventCategory, ':ee': edfi!.educationalEnvironment, ':aer': edfi!.attendanceEventReason ?? null,
            ':now': now, ':by': context.userId, ':v': current, ':next': current + 1, ':cit': row.checkInTime ?? null,
            ...(row.studentName && { ':name': row.studentName }),
            ...(excused && { ':excused': true }),
            ...(!mark.academicYearId && req.academicYearId && { ':year': req.academicYearId }),
          },
        },
      });
      outcome = { studentId: row.studentId, result: 'updated', version: current + 1, ownerSectionId: state.ownerSectionId };
    }

    const dayItem = {
      ...state,
      tenantId: t,
      entityKey: dayKey,
      entityType: 'ATTEND_DAY',
      gsi3pk: GSIKeyBuilder.attendanceDate(t, req.schoolId, req.date),
      gsi3sk: DayStateKeys.gsi3sk(row.studentId),
      updatedAt: now,
    };
    items.push({
      Put: {
        TableName: table,
        Item: dayItem,
        ConditionExpression: day ? '#version = :dv' : 'attribute_not_exists(entityKey)',
        ...(day && { ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':dv': day.version } }),
      },
    });
    items.push({
      ConditionCheck: {
        TableName: table,
        Key: { tenantId: t, entityKey: sectionKey },
        ConditionExpression: `attribute_exists(entityKey) AND (attribute_not_exists(isActive) OR isActive <> :false) AND ${SECTION_OPEN.condition}`,
        ExpressionAttributeNames: { ...SECTION_OPEN.names },
        ExpressionAttributeValues: { ':false': false, ...SECTION_OPEN.values },
      },
    });
    // The roster row this decision read is the one still there: a drop or move since then aborts the save.
    items.push({
      ConditionCheck: {
        TableName: table,
        Key: { tenantId: t, entityKey: enrollKey },
        ConditionExpression: enrollment.updatedAt ? 'updatedAt = :seen' : 'attribute_exists(entityKey) AND attribute_not_exists(updatedAt)',
        ...(enrollment.updatedAt && { ExpressionAttributeValues: { ':seen': enrollment.updatedAt } }),
      },
    });
    items.push(remember(outcome));

    const mutationId = `${req.mutationId}#${row.studentId}`;
    const event: AcademicAuditEvent = row.op === 'clear'
      ? {
        schoolId: req.schoolId,
        action: 'SECTION_ATTENDANCE_CLEARED',
        target: { type: 'StudentSectionAttendanceEvent', id: markKey },
        // The whole deleted record, without its table and index keys, so the audit row can restore it.
        before: Object.fromEntries(Object.entries(mark!).filter(([k]) => k !== 'tenantId' && k !== 'entityKey' && !/^gsi\d+(pk|sk)$/.test(k))),
        mutationId,
      }
      : { ...markEvent(req.schoolId, markKey, mark ?? undefined, { status: row.status, reason: row.reason?.trim() || undefined, note: row.note, source: row.source, excused }), mutationId };
    return { items, events: [event], outcome, alwaysAudit: row.op === 'clear' };
  }
}
