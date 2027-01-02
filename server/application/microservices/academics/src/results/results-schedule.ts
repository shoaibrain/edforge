import { Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { TermAttendanceBasis } from '../attendance/attendance.service';
import { academicFlagOn, newOutboxItem, type JobRowReader, type OutboxItem } from '@app/common-utils';
import type { BulkPublishResultCardsDto, BulkPublishResultCardsResponseDto } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { SystemMessagesService } from '../messaging/system/system-messages.service';

/**
 * #2381 — an exam's results go out at a time set ahead. One row per exam
 * holds the schedule; each set or change also writes an outbox item due at
 * that time, and the outbox sweep (every five minutes) delivers it to
 * `ScheduledResultsPublisher`, which runs the same bulk publish as
 * `POST /academics/result-cards?action=publish`.
 */
export const PUBLISH_SCHEDULED_RESULTS = 'PUBLISH_SCHEDULED_RESULTS';

export type ResultsScheduleStatus = 'scheduled' | 'cancelled' | 'publishing' | 'published' | 'failed';

export interface ResultsScheduleEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'RESULTS_PUBLISH_SCHEDULE';
  schoolId: string;
  examId: string;
  status: ResultsScheduleStatus;
  publishAt: string;
  notes?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
  cancelledAt?: string;
  /** The run that holds the publish; set while `publishing`. */
  claimId?: string;
  claimedAt?: string;
  firedAt?: string;
  result?: Omit<BulkPublishResultCardsResponseDto, 'examId'>;
  errorCode?: string;
  /** `acadCardAttendance`: the term as read when the time was set, for the run that has no token. Never in a response. */
  attendanceBasis?: TermAttendanceBasis;
  /** The school's leaders when the time was set (Principal, VicePrincipal), told if it cannot go out. Never in a response. */
  leaderUserIds?: string[];
}

/** What the routes answer; `status: 'none'` when the exam has never had a schedule. */
export interface ResultsScheduleResponse {
  schoolId: string;
  examId: string;
  status: ResultsScheduleStatus | 'none';
  publishAt?: string;
  notes?: string;
  updatedAt?: string;
  updatedBy?: string;
  version?: number;
  cancelledAt?: string;
  firedAt?: string;
  result?: Omit<BulkPublishResultCardsResponseDto, 'examId'>;
  errorCode?: string;
}

export function resultsScheduleKey(schoolId: string, examId: string): string {
  return `RESULTS_SCHEDULE#${schoolId}#${examId}`;
}

export function toScheduleResponse(row: ResultsScheduleEntity | null, schoolId: string, examId: string): ResultsScheduleResponse {
  if (!row) return { schoolId, examId, status: 'none' };
  return {
    schoolId: row.schoolId,
    examId: row.examId,
    status: row.status,
    publishAt: row.publishAt,
    ...(row.notes !== undefined && { notes: row.notes }),
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
    version: row.version,
    ...(row.cancelledAt && { cancelledAt: row.cancelledAt }),
    ...(row.firedAt && { firedAt: row.firedAt }),
    ...(row.result && { result: row.result }),
    ...(row.errorCode && { errorCode: row.errorCode }),
  };
}

export interface ResultsSchedulePayload extends Record<string, unknown> {
  schoolId: string;
  examId: string;
  publishAt: string;
}

/** The outbox item that publishes the exam's results when due. */
export function scheduledResultsItem(tenantId: string, payload: ResultsSchedulePayload, now: Date = new Date()): OutboxItem<ResultsSchedulePayload> {
  const item = newOutboxItem<ResultsSchedulePayload>(tenantId, PUBLISH_SCHEDULED_RESULTS, payload, now);
  return { ...item, nextAttemptAt: payload.publishAt, gsi15sk: payload.publishAt };
}

/** The bulk publish the scheduled run calls: the operator path, on the client it is given. */
export interface ExamCardsPublisher {
  publishExamCards(
    dto: BulkPublishResultCardsDto, context: RequestContext, client?: DynamoDBDocumentClient, attendanceBasis?: TermAttendanceBasis,
  ): Promise<BulkPublishResultCardsResponseDto>;
}

/** The schedule fired but the person who set it may no longer publish results, so nothing went out. */
export const RESULTS_SCHEDULE_SETTER_NOT_ALLOWED = 'RESULTS_SCHEDULE_SETTER_NOT_ALLOWED';
/** The schedule fired while `acadResultsSchedule` was off (or could not be read), so nothing went out: the switch is the emergency stop. */
export const RESULTS_SCHEDULE_SWITCHED_OFF = 'RESULTS_SCHEDULE_SWITCHED_OFF';
/** A card could not be published, so none of the run's cards went out. */
export const RESULTS_HELD = 'RESULTS_HELD';
type ScheduleFailure = typeof RESULTS_SCHEDULE_SETTER_NOT_ALLOWED | typeof RESULTS_SCHEDULE_SWITCHED_OFF | typeof RESULTS_HELD;
const FAILURE_ALERT: Record<ScheduleFailure, { dedupe: string; body: string }> = {
  [RESULTS_HELD]: {
    dedupe: 'held',
    body: 'The exam results set to publish now were not published, because some report cards could not be published. None went to families. A leader can check them and publish by hand.',
  },
  [RESULTS_SCHEDULE_SETTER_NOT_ALLOWED]: {
    dedupe: 'setter_not_allowed',
    body: 'The exam results set to publish now were not published, because the person who set the time can no longer publish results. A leader can publish them by hand.',
  },
  [RESULTS_SCHEDULE_SWITCHED_OFF]: {
    dedupe: 'switched_off',
    body: 'The exam results set to publish now were not published, because scheduled publishing is turned off for this school. A leader can publish them by hand.',
  },
};
export const RESULTS_SCHEDULE_ALERT_SOURCE = 'results.schedule_failed';
/** School roles that may publish results on a schedule, besides TenantAdmin (`result-cards:manage`). */
export const RESULTS_SCHEDULE_SETTER_ROLES: readonly string[] = ['Principal'];
/** The school's leaders, told when a scheduled publish cannot go out. */
export const RESULTS_SCHEDULE_LEADER_ROLES: readonly string[] = ['Principal', 'VicePrincipal'];

const activeUser = (user: Record<string, unknown> | null | undefined) => !!user && (user.status === 'active' || user.status === undefined);

/** `resource:action` patterns as identity matches them: `*` for either part. */
function grants(pattern: string, resource: string, action: string): boolean {
  const [r, a] = pattern.split(':');
  return (r === '*' || r === resource) && (a === '*' || a === action);
}

/**
 * Whether the user may still act as one of `roles` at the school now, read
 * from identity's own rows (the same rows identity's permission check reads):
 * an active TenantAdmin, or an active user with an active, unexpired role at
 * the school among `roles` and no deny override on `result-cards:manage`.
 * A failed read throws; the caller treats that as not allowed.
 */
export async function schoolRoleHeld(
  read: JobRowReader,
  tenantId: string,
  userId: string,
  schoolId: string,
  roles: readonly string[],
  now: Date = new Date(),
): Promise<boolean> {
  const user = await read(tenantId, `USER#${userId}`);
  if (!activeUser(user)) return false;
  if (user!.globalRole === 'TenantAdmin') return true;
  const row = await read(tenantId, `USER#${userId}#ROLE#${schoolId}`);
  if (!row || row.isActive !== true) return false;
  if (typeof row.expiresAt === 'string' && new Date(row.expiresAt) <= now) return false;
  const overrides = Array.isArray(row.permissionOverrides) ? (row.permissionOverrides as Array<{ resource?: string; action?: string; effect?: string }>) : [];
  if (overrides.some((o) => o.effect === 'deny' && grants(`${o.resource}:${o.action}`, 'result-cards', 'manage'))) return false;
  const held = Array.isArray(row.roles) && row.roles.includes(row.role) ? (row.roles as string[]) : [row.role as string];
  return held.some((r) => roles.includes(r));
}

/** Who the scheduled run checks and tells, from identity's rows. */
export interface ResultsScheduleAuthority {
  /** The setter still holds `result-cards:manage` at the school: Principal or TenantAdmin, still active. Throws when it cannot be told. */
  setterAllowed(tenantId: string, userId: string, schoolId: string, now: Date): Promise<boolean>;
  /** The staff party keys (`staff:{staffId}`) of those among `userIds` who still lead the school. */
  leaderParties(tenantId: string, schoolId: string, userIds: readonly string[], now: Date): Promise<string[]>;
}

/** The authority on identity-table reads (the worker's role has GetItem there). */
export class IdentityTableScheduleAuthority implements ResultsScheduleAuthority {
  constructor(private readonly read: JobRowReader) {}

  setterAllowed(tenantId: string, userId: string, schoolId: string, now: Date): Promise<boolean> {
    return schoolRoleHeld(this.read, tenantId, userId, schoolId, RESULTS_SCHEDULE_SETTER_ROLES, now);
  }

  async leaderParties(tenantId: string, schoolId: string, userIds: readonly string[], now: Date): Promise<string[]> {
    const parties: string[] = [];
    for (const userId of [...new Set(userIds)]) {
      try {
        if (!(await schoolRoleHeld(this.read, tenantId, userId, schoolId, RESULTS_SCHEDULE_LEADER_ROLES, now))) continue;
        const staffId = (await this.read(tenantId, `USER#${userId}`))?.staffId;
        if (typeof staffId === 'string' && staffId) parties.push(`staff:${staffId}`);
      } catch {
        // One leader's rows unreadable: tell the others.
      }
    }
    return [...new Set(parties)];
  }
}

/** A claim older than this belongs to a run that died (a Lambda run lasts at most 15 minutes). */
export const CLAIM_STALE_MS = 15 * 60 * 1000;

export type ScheduledResultsOutcome = 'published' | 'skipped' | 'failed';

/**
 * Publishes an exam's results once, at the time the outbox item carries, and
 * only while the schedule still holds that time: a cancelled, changed (the
 * new time has its own item) or already fired schedule is left alone.
 *
 * Runs twice safely. The run first claims the schedule with a conditional
 * write; a second run that finds it published skips, and one that finds a
 * live claim throws so the outbox retries it later (and then skips). A claim
 * whose run died is taken over after `CLAIM_STALE_MS`. The bulk publish
 * itself skips cards already published, so a taken-over run finishes the
 * rest without publishing a card twice. An early delivery throws, so the
 * outbox retries it when due.
 */
export class ScheduledResultsPublisher {
  private readonly logger = new Logger(ScheduledResultsPublisher.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getTableName' | 'getItem'>,
    private readonly cards: ExamCardsPublisher,
    private readonly authority: ResultsScheduleAuthority,
    private readonly messages: Pick<SystemMessagesService, 'send'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
    private readonly switchOn: (item: Pick<OutboxItem, 'tenantId'>) => Promise<boolean> = (item) => academicFlagOn('acadResultsSchedule', item.tenantId),
  ) {}

  async handle(item: OutboxItem): Promise<ScheduledResultsOutcome> {
    const p = item.payload as Partial<ResultsSchedulePayload>;
    if (!p.schoolId || !p.examId || !p.publishAt) {
      this.logger.error({ action: 'results.scheduled_publish.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    const at = this.now();
    if (Date.parse(p.publishAt) > at.getTime()) throw new Error(`scheduled for ${p.publishAt}, not due`);
    const client = this.ddb.getSystemClient();
    const key = resultsScheduleKey(p.schoolId, p.examId);
    const row = await this.ddb.getItem<ResultsScheduleEntity>(client, item.tenantId, key);
    if (!this.live(row, p.publishAt)) {
      this.logger.log({ action: 'results.scheduled_publish.skipped', examId: p.examId, status: (row as ResultsScheduleEntity | null)?.status ?? 'none' });
      return 'skipped';
    }

    const claimId = this.newId();
    try {
      await this.update(client, item.tenantId, key,
        'SET #status = :publishing, claimId = :claim, claimedAt = :now',
        'publishAt = :at AND (#status = :scheduled OR (#status = :publishing AND claimedAt < :stale))',
        { ':publishing': 'publishing', ':scheduled': 'scheduled', ':claim': claimId, ':now': at.toISOString(), ':at': p.publishAt, ':stale': new Date(at.getTime() - CLAIM_STALE_MS).toISOString() });
    } catch (error) {
      if (!isConditionFailed(error)) throw error;
      const after = await this.ddb.getItem<ResultsScheduleEntity>(client, item.tenantId, key);
      if (after?.status === 'publishing' && after.publishAt === p.publishAt) throw new Error('scheduled publish already running');
      this.logger.log({ action: 'results.scheduled_publish.skipped', examId: p.examId, status: after?.status ?? 'none' });
      return 'skipped';
    }

    // Turning the switch off is the emergency stop: off, or unreadable, nothing goes out.
    let switchedOn = false;
    try {
      switchedOn = await this.switchOn(item);
    } catch (error) {
      this.logger.warn({ action: 'results.scheduled_publish.switch_read_failed', examId: p.examId, error: error instanceof Error ? error.message : String(error) });
    }
    if (!switchedOn) return this.failAndTell(client, item.tenantId, key, claimId, row, at, RESULTS_SCHEDULE_SWITCHED_OFF);

    // The person who set the time must still be allowed to publish now; when
    // that cannot be told, nothing goes out.
    let allowed = false;
    try {
      allowed = await this.authority.setterAllowed(item.tenantId, row.updatedBy, p.schoolId, at);
    } catch (error) {
      this.logger.warn({ action: 'results.scheduled_publish.setter_lookup_failed', examId: p.examId, error: error instanceof Error ? error.message : String(error) });
    }
    if (!allowed) return this.failAndTell(client, item.tenantId, key, claimId, row, at, RESULTS_SCHEDULE_SETTER_NOT_ALLOWED);

    // The person who set the time is who publishes, as if they pressed publish then.
    const context = { tenantId: item.tenantId, userId: row.updatedBy, email: '', role: 'system', jwtToken: '' } as RequestContext;
    let result: BulkPublishResultCardsResponseDto;
    try {
      result = await this.cards.publishExamCards(
        { schoolId: p.schoolId, examId: p.examId, ...(row.notes && { notes: row.notes }) }, context, client,
        ...((row.attendanceBasis ? [row.attendanceBasis] : []) as [TermAttendanceBasis?]),
      );
    } catch (error) {
      if (error instanceof NotFoundException) {
        const code = (error.getResponse() as { errorCode?: string }).errorCode ?? 'EXAM_NOT_FOUND';
        await this.finish(client, item.tenantId, key, claimId, 'failed', at, { errorCode: code });
        this.logger.warn({ action: 'results.scheduled_publish.failed', examId: p.examId, errorCode: code });
        return 'failed';
      }
      // Free the claim so the outbox retry can take it straight away.
      await this.update(client, item.tenantId, key, 'SET claimedAt = :none', 'claimId = :claim', { ':none': '', ':claim': claimId }).catch(() => undefined);
      throw error;
    }
    const counts = { published: result.published, alreadyPublished: result.alreadyPublished, held: result.held, leftOut: result.leftOut, failed: result.failed };
    if (result.held) return this.failAndTell(client, item.tenantId, key, claimId, row, at, RESULTS_HELD, counts);
    await this.finish(client, item.tenantId, key, claimId, 'published', at, { result: counts });
    this.logger.log({ action: 'results.scheduled_publish.published', examId: p.examId, published: counts.published, alreadyPublished: counts.alreadyPublished, failed: counts.failed.length });
    return 'published';
  }

  /** Publishes nothing: tells the leaders, then marks the schedule failed with the reason. */
  private async failAndTell(
    client: DynamoDBDocumentClient, tenantId: string, key: string, claimId: string,
    row: ResultsScheduleEntity, at: Date, errorCode: ScheduleFailure, result?: unknown,
  ): Promise<ScheduledResultsOutcome> {
    try {
      await this.tellLeaders(tenantId, row, at, errorCode);
    } catch (error) {
      // Free the claim so the retry checks again and tells them (the dedupe key sends it once).
      await this.update(client, tenantId, key, 'SET claimedAt = :none', 'claimId = :claim', { ':none': '', ':claim': claimId }).catch(() => undefined);
      throw error;
    }
    await this.finish(client, tenantId, key, claimId, 'failed', at, { errorCode, result });
    this.logger.warn({ action: 'results.scheduled_publish.failed', examId: row.examId, errorCode });
    return 'failed';
  }

  /** The school's leaders, in-app: the results did not go out at the time set. */
  private async tellLeaders(tenantId: string, row: ResultsScheduleEntity, at: Date, reason: ScheduleFailure): Promise<void> {
    const candidates = (row.leaderUserIds ?? []).filter((u) => u !== row.updatedBy);
    const recipients = candidates.length > 0 ? await this.authority.leaderParties(tenantId, row.schoolId, candidates, at) : [];
    if (recipients.length === 0) {
      this.logger.warn({ action: 'results.scheduled_publish.no_leaders', examId: row.examId });
      return;
    }
    const sent = await this.messages.send({ tenantId }, {
      schoolId: row.schoolId,
      source: RESULTS_SCHEDULE_ALERT_SOURCE,
      dedupeKey: `${row.examId}:${row.publishAt}:${FAILURE_ALERT[reason].dedupe}`,
      category: 'general',
      recipients,
      title: 'Scheduled results were not published',
      body: FAILURE_ALERT[reason].body,
      channels: ['in_app'],
    });
    this.logger.log({ action: 'results.scheduled_publish.leaders_told', examId: row.examId, recipients: recipients.length, status: sent.status });
  }

  private live(row: ResultsScheduleEntity | null, publishAt: string): row is ResultsScheduleEntity {
    return !!row && row.publishAt === publishAt && (row.status === 'scheduled' || row.status === 'publishing');
  }

  private async finish(client: DynamoDBDocumentClient, tenantId: string, key: string, claimId: string, status: 'published' | 'failed', at: Date, extra: { result?: unknown; errorCode?: string }): Promise<void> {
    const sets = ['#status = :status', 'firedAt = :now', 'updatedAt = :now', '#version = #version + :one'];
    const values: Record<string, unknown> = { ':status': status, ':now': at.toISOString(), ':one': 1, ':claim': claimId };
    if (extra.result) { sets.push('#result = :result'); values[':result'] = extra.result; }
    if (extra.errorCode) { sets.push('errorCode = :code'); values[':code'] = extra.errorCode; }
    await this.update(client, tenantId, key, `SET ${sets.join(', ')} REMOVE claimId, claimedAt`, 'claimId = :claim', values, { '#result': 'result' });
  }

  private async update(client: DynamoDBDocumentClient, tenantId: string, key: string, expression: string, condition: string, values: Record<string, unknown>, names: Record<string, string> = {}): Promise<void> {
    const used = (n: string) => expression.includes(n) || condition.includes(n);
    const allNames: Record<string, string> = { ...names };
    if (used('#status')) allNames['#status'] = 'status';
    if (used('#version')) allNames['#version'] = 'version';
    for (const n of Object.keys(allNames)) if (!used(n)) delete allNames[n];
    await client.send(new UpdateCommand({
      TableName: this.ddb.getTableName(),
      Key: { tenantId, entityKey: key },
      UpdateExpression: expression,
      ConditionExpression: condition,
      ExpressionAttributeValues: values,
      ...(Object.keys(allNames).length > 0 && { ExpressionAttributeNames: allNames }),
    }));
  }
}

export function isConditionFailed(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException';
}
