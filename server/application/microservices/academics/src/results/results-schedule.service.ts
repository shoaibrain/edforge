import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { z } from 'zod';
import { academicFlagOn } from '@app/common-utils';
import { AttendanceService } from '../attendance/attendance.service';
import type { Exam } from '../common/entities/exam.entity';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { IdentityClientService } from '../common/services/identity-client.service';
import {
  RESULTS_SCHEDULE_LEADER_ROLES,
  isConditionFailed,
  resultsScheduleKey,
  scheduledResultsItem,
  toScheduleResponse,
  type ResultsScheduleEntity,
  type ResultsScheduleResponse,
} from './results-schedule';
import { SetResultsScheduleBody } from './results-schedule.dto';

const uuid = z.string().uuid();


/** Status values a set, change or cancel may start from. */
const OPEN: ReadonlyArray<ResultsScheduleEntity['status']> = ['scheduled', 'cancelled'];

/**
 * #2381 — set, change and cancel the time an exam's results publish on their
 * own. Behind `acadResultsSchedule` (off by default): off, setting or changing
 * a time is refused, while reading and cancelling still work so a schedule
 * set before the switch went off can be seen and stopped. Off is also the
 * emergency stop: a schedule that comes due while it is off publishes nothing.
 */
@Injectable()
export class ResultsScheduleService {
  private readonly logger = new Logger(ResultsScheduleService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    @Optional() private readonly identity?: IdentityClientService,
    @Optional() private readonly attendance?: AttendanceService,
  ) {}

  async get(schoolId: string, examId: string, context: RequestContext): Promise<ResultsScheduleResponse> {
    this.ids(schoolId, examId);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    return toScheduleResponse(await this.load(client, schoolId, examId, context), schoolId, examId);
  }

  async set(schoolId: string, examId: string, body: unknown, context: RequestContext, now: Date = new Date()): Promise<ResultsScheduleResponse> {
    this.ids(schoolId, examId);
    if (!(await academicFlagOn('acadResultsSchedule', context.tenantId))) {
      throw new ConflictException({ errorCode: 'RESULTS_SCHEDULE_DISABLED', message: 'Scheduled results publishing is not turned on for this school', meta: { flag: 'acadResultsSchedule' } });
    }
    const parsed = SetResultsScheduleBody.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ errorCode: 'VALIDATION_ERROR', message: 'Invalid schedule', details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    const publishAt = new Date(parsed.data.publishAt).toISOString();
    if (Date.parse(publishAt) <= now.getTime()) {
      throw new BadRequestException({ errorCode: 'RESULTS_SCHEDULE_PAST', message: 'publishAt must be in the future', meta: { publishAt } });
    }
    const notes = parsed.data.notes || undefined;

    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.ddb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ errorCode: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found in school ${schoolId}` });
    }
    const before = await this.load(client, schoolId, examId, context);
    if (before) this.assertOpen(before, now);
    if (before?.status === 'scheduled' && before.publishAt === publishAt && before.notes === notes) {
      return toScheduleResponse(before, schoolId, examId);
    }

    const attendanceBasis = await this.attendanceBasis(exam, context, publishAt);
    const leaderUserIds = await this.leaders(schoolId, context, before?.leaderUserIds);
    const at = now.toISOString();
    const row: ResultsScheduleEntity = {
      tenantId: context.tenantId,
      entityKey: resultsScheduleKey(schoolId, examId),
      entityType: 'RESULTS_PUBLISH_SCHEDULE',
      schoolId,
      examId,
      status: 'scheduled',
      publishAt,
      ...(notes !== undefined && { notes }),
      ...(leaderUserIds.length > 0 && { leaderUserIds }),
      ...(attendanceBasis && { attendanceBasis }),
      createdAt: before?.createdAt ?? at,
      createdBy: before?.createdBy ?? context.userId,
      updatedAt: at,
      updatedBy: context.userId,
      version: (before?.version ?? 0) + 1,
    };
    const table = this.ddb.getTableName();
    const put = before
      ? { Put: { TableName: table, Item: row, ConditionExpression: '#version = :v AND #status IN (:scheduled, :cancelled)', ExpressionAttributeNames: { '#version': 'version', '#status': 'status' }, ExpressionAttributeValues: { ':v': before.version, ':scheduled': 'scheduled', ':cancelled': 'cancelled' } } }
      : { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } };
    const outbox = new AcademicsOutbox(this.ddb).transactPut(scheduledResultsItem(context.tenantId, { schoolId, examId, publishAt }, now));
    try {
      await this.audit.transact(client, context, [put, outbox], [{
        schoolId,
        action: before?.status === 'scheduled' ? 'RESULTS_SCHEDULE_CHANGED' : 'RESULTS_SCHEDULE_SET',
        target: { type: 'exam', id: examId },
        ...(before && { before: { status: before.status, publishAt: before.publishAt } }),
        after: { status: row.status, publishAt },
      }]);
    } catch (error) {
      if (isConditionFailed(error)) throw this.conflict();
      throw error;
    }
    return toScheduleResponse(row, schoolId, examId);
  }

  private async attendanceBasis(exam: Exam, context: RequestContext, publishAt: string) {
    if (!this.attendance || !(await academicFlagOn('acadCardAttendance', context.tenantId))) return undefined;
    try {
      return await this.attendance.termBasis(exam.schoolId, exam.academicYearId, exam.termId, context, new Date(publishAt)) ?? undefined;
    } catch (error) {
      this.logger.warn(`Results scheduled without attendance for exam ${exam.examId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  async cancel(schoolId: string, examId: string, context: RequestContext, now: Date = new Date()): Promise<ResultsScheduleResponse> {
    this.ids(schoolId, examId);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const before = await this.load(client, schoolId, examId, context);
    if (!before) {
      throw new NotFoundException({ errorCode: 'RESULTS_SCHEDULE_NOT_FOUND', message: `Exam ${examId} has no scheduled results publish` });
    }
    this.assertOpen(before, now);
    if (before.status === 'cancelled') return toScheduleResponse(before, schoolId, examId);

    const at = now.toISOString();
    const row: ResultsScheduleEntity = { ...before, status: 'cancelled', cancelledAt: at, updatedAt: at, updatedBy: context.userId, version: before.version + 1 };
    try {
      await this.audit.transact(client, context, [{
        Put: {
          TableName: this.ddb.getTableName(),
          Item: row,
          ConditionExpression: '#version = :v AND #status = :scheduled AND publishAt = :at',
          ExpressionAttributeNames: { '#version': 'version', '#status': 'status' },
          ExpressionAttributeValues: { ':v': before.version, ':scheduled': 'scheduled', ':at': before.publishAt },
        },
      }], [{
        schoolId,
        action: 'RESULTS_SCHEDULE_CANCELLED',
        target: { type: 'exam', id: examId },
        before: { status: before.status, publishAt: before.publishAt },
        after: { status: 'cancelled' },
      }]);
    } catch (error) {
      if (isConditionFailed(error)) throw this.conflict();
      throw error;
    }
    return toScheduleResponse(row, schoolId, examId);
  }

  /** A schedule can change only before it fires: not once it is due, publishing, published or failed. */
  private assertOpen(row: ResultsScheduleEntity, now: Date): void {
    if (!OPEN.includes(row.status)) {
      throw new ConflictException({ errorCode: 'RESULTS_SCHEDULE_FIRED', message: 'This schedule has already fired and can no longer be changed', meta: { status: row.status } });
    }
    if (row.status === 'scheduled' && Date.parse(row.publishAt) <= now.getTime()) {
      throw new ConflictException({ errorCode: 'RESULTS_SCHEDULE_DUE', message: 'The scheduled time has passed; the results are being published', meta: { publishAt: row.publishAt } });
    }
  }

  /**
   * The school's leaders as the time is set, on the setter's own token: told
   * if the publish cannot go out (the worker has no token to list them then).
   * Best effort: a failed read keeps the list from before, and never stops the set.
   */
  private async leaders(schoolId: string, context: RequestContext, previous: string[] = []): Promise<string[]> {
    if (!this.identity) return previous;
    try {
      const lists = await Promise.all(RESULTS_SCHEDULE_LEADER_ROLES.map((role) => this.identity!.listSchoolUserIds(schoolId, role, context)));
      return [...new Set(lists.flat())].slice(0, 50);
    } catch (error) {
      this.logger.warn({ action: 'results.schedule.leaders_unavailable', schoolId, error: error instanceof Error ? error.message : String(error) });
      return previous;
    }
  }

  private conflict(): ConflictException {
    return new ConflictException({ errorCode: 'RESULTS_SCHEDULE_CONFLICT', message: 'The schedule changed at the same time; reload and try again' });
  }

  private async load(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, schoolId: string, examId: string, context: RequestContext): Promise<ResultsScheduleEntity | null> {
    return this.ddb.getItem<ResultsScheduleEntity>(client, context.tenantId, resultsScheduleKey(schoolId, examId));
  }

  private ids(schoolId: string, examId: string): void {
    if (!uuid.safeParse(schoolId).success || !uuid.safeParse(examId).success) {
      throw new BadRequestException({ errorCode: 'VALIDATION_ERROR', message: 'schoolId and examId must be UUIDs' });
    }
  }
}
