import { Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { BulkPublishResultCardsDto, BulkPublishResultCardsResponseDto } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';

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
  publishExamCards(dto: BulkPublishResultCardsDto, context: RequestContext, client?: DynamoDBDocumentClient): Promise<BulkPublishResultCardsResponseDto>;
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
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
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

    // The person who set the time is who publishes, as if they pressed publish then.
    const context = { tenantId: item.tenantId, userId: row.updatedBy, email: '', role: 'system', jwtToken: '' } as RequestContext;
    let result: BulkPublishResultCardsResponseDto;
    try {
      result = await this.cards.publishExamCards({ schoolId: p.schoolId, examId: p.examId, ...(row.notes && { notes: row.notes }) }, context, client);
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
    const counts = { published: result.published, alreadyPublished: result.alreadyPublished, failed: result.failed };
    await this.finish(client, item.tenantId, key, claimId, 'published', at, { result: counts });
    this.logger.log({ action: 'results.scheduled_publish.published', examId: p.examId, published: counts.published, alreadyPublished: counts.alreadyPublished, failed: counts.failed.length });
    return 'published';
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
