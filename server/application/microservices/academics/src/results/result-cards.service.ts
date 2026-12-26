/**
 * ResultCards Service — Sprint A.4.4 + A.4.5
 *
 * Handles operator-facing PATCH endpoints (conduct, remark, publish)
 * and GET/LIST. CREATE is intentionally absent — ResultCard rows are
 * written exclusively by the result-batch Lambda (A.4.3) in response to
 * `exam.closed` events.
 *
 * **State machine (A.4.5):**
 *   draft ─→ published  (single irreversible; terminal in V1)
 *
 * Re-publish attempt → 409 `RESULT_ALREADY_PUBLISHED` (NOT 200 no-op).
 * Difference from Exam state machine where same-state is 200 no-op:
 * publish is operationally significant — operator must KNOW it's done.
 *
 * **R42 mitigation:** ResultCard rows surface the correct studentId
 * (resolved at Lambda aggregation time from Enrollment, not from
 * ExamScore.studentId which may be 'unknown' for bulk-written A.3 rows).
 *
 * **Invariant 3:** keyed by enrollmentId. PATCH/GET endpoints require
 * the operator to supply `enrollmentId` (query param) so we can do an
 * efficient GetItem rather than a scan. The frontend (or the Lambda's
 * write path) already knows the enrollmentId for any card it touches.
 *
 * @see docs/pilot-greenlight/a4-sprint-plan.md §4 A.4.4 + A.4.5
 */

import {
  Injectable,
  Logger,
  NotFoundException, Optional,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import {
  academicFlagOn, trackPendingWork, decodeKey, decodeOffset, encodeKey, queryEveryPage,
  VERSION_CONFLICT, versionConflictOr, versionGuard, withGuard, type VersionGuard,
} from '@app/common-utils';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Exam } from '../common/entities/exam.entity';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import {
  ResultCard,
} from '../common/entities/result-card.entity';
import {
  EntityKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import type {
  ResultCardAttendanceDto,
  ResultCardGradingKeyDto,
  UpdateResultCardConductDto,
  UpdateResultCardRemarkDto,
  ResultCardPublishDto,
  BulkPublishResultCardsDto,
  BulkPublishResultCardsResponseDto,
  ResultCardResponseDto,
  ResultCardFilterDto,
} from '@aibrains/shared-types';
import { resultCardEntityToDto } from '../common/mappers/result-card.mapper';
import { EnrollmentTransitionHandlerService } from '../enrollment/enrollment-transition-handler.service';
import { withPositions } from './card-positions';
import { AttendanceService, type TermAttendanceBasis } from '../attendance/attendance.service';
import type { GradingPolicyEntity } from '../common/entities/grading-policy.entity';
import { cardsOfStudent } from './student-cards';
import { isAtCheckedSchool } from '../common/school-boundary';

interface ResultCardListResult {
  items: ResultCardResponseDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
}

@Injectable()
export class ResultCardsService {
  private readonly logger = new Logger(ResultCardsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    // Sprint D.2.9 — synchronous in-process subscriber. Called after the
    // publish + event-emit succeed. Errors are swallowed inside the
    // handler so they never poison the publish path.
    private readonly transitionHandler: EnrollmentTransitionHandlerService,
    @Optional() private readonly attendanceService?: AttendanceService,
  ) {}

  // ==========================================================================
  // READ
  // ==========================================================================

  /**
   * Get a single ResultCard. Requires `enrollmentId` for efficient
   * GetItem (the entityKey is `RESULT_CARD#{enrollmentId}#{cardId}`).
   */
  async getResultCard(
    cardId: string,
    enrollmentId: string,
    context: RequestContext,
    schoolId?: string,
  ): Promise<ResultCardResponseDto> {
    this.logger.debug(`getResultCard: cardId=${cardId} enrollmentId=${enrollmentId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const entity = await this.dynamoDBClient.getItem<ResultCard>(
      client,
      context.tenantId,
      EntityKeyBuilder.resultCard(enrollmentId, cardId),
    );

    if (!entity || !entity.isActive || !isAtCheckedSchool(entity, schoolId, context)) {
      throw new NotFoundException({
        errorCode: 'RESULT_CARD_NOT_FOUND',
        message: `ResultCard ${cardId} for enrollment ${enrollmentId} not found`,
      });
    }

    const [positioned] = await withPositions(this.dynamoDBClient, client, context.tenantId, [entity]);
    return resultCardEntityToDto(positioned!);
  }

  /**
   * List ResultCards with filters. Routing depends on the most specific
   * filter:
   *   - `examId` → GSI3 (exam-scope): `exam#{examId}` PK
   *   - `enrollmentId` → GSI2 (enrollment-scope cross-AY): `enrollment#{enrollmentId}` PK
   *   - `schoolId` → GSI1 (school-scope) with filter expressions
   *
   * At least ONE of {schoolId, examId, enrollmentId} MUST be provided.
   * `schoolId` with `studentId` reads that student's enrollments instead: an
   * index page is cut before its filter runs, so it would miss the student.
   */
  async listResultCards(
    filter: ResultCardFilterDto,
    context: RequestContext,
    limit: number = 50,
    cursor?: string,
  ): Promise<ResultCardListResult> {
    if (!filter.schoolId && !filter.examId && !filter.enrollmentId) {
      throw new BadRequestException({
        errorCode: 'RESULT_CARD_FILTER_TOO_BROAD',
        message: 'one of schoolId, examId, or enrollmentId is required',
      });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const { schoolId, studentId } = filter;
    if (schoolId && studentId && !filter.enrollmentId) {
      return this.listStudentCards(client, { ...filter, schoolId, studentId }, context, limit, cursor);
    }

    const filterExpression = this.buildFilterExpression(filter);
    const filterValues = this.buildFilterValues(filter);
    const filterNames = this.buildFilterNames(filter);
    const exclusiveStartKey = this.decodeCursor(cursor);
    const tenantIdFilter = filterExpression ? `(${filterExpression}) AND tenantId = :tenantId` : 'tenantId = :tenantId';
    const tenantIdValues = { ...filterValues, ':tenantId': context.tenantId };

    // Route to the most efficient index
    let result: PaginatedResult<ResultCard>;
    if (filter.examId) {
      result = await this.dynamoDBClient.queryGSI<ResultCard>(
        client,
        'GSI3',
        `exam#${filter.examId}`,
        'result-card#',
        'begins_with',
        tenantIdFilter,
        tenantIdValues,
        filterNames,
        limit,
        true,
        exclusiveStartKey,
      );
    } else if (filter.enrollmentId) {
      result = await this.dynamoDBClient.queryGSI<ResultCard>(
        client,
        'GSI2',
        `enrollment#${filter.enrollmentId}`,
        'result-card#',
        'begins_with',
        tenantIdFilter,
        tenantIdValues,
        filterNames,
        limit,
        true,
        exclusiveStartKey,
      );
    } else {
      // schoolId only — GSI1 school-scope
      result = await this.dynamoDBClient.queryGSI<ResultCard>(
        client,
        'GSI1',
        `tenant#${context.tenantId}#school#${filter.schoolId}`,
        'result-card#',
        'begins_with',
        filterExpression,
        filterValues,
        filterNames,
        limit,
        true,
        exclusiveStartKey,
      );
    }

    return {
      items: (await withPositions(this.dynamoDBClient, client, context.tenantId, result.items.filter((e) => e.isActive)))
        .map((e) => resultCardEntityToDto(e)),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /** One student's cards at the school, in the school index's order, paged by offset. */
  private async listStudentCards(
    client: DynamoDBDocumentClient,
    filter: ResultCardFilterDto & { schoolId: string; studentId: string },
    context: RequestContext,
    limit: number,
    cursor?: string,
  ): Promise<ResultCardListResult> {
    const matching = (await cardsOfStudent(this.dynamoDBClient, client, filter.studentId, filter, context))
      .filter((c) =>
        c.isActive
        && c.schoolId === filter.schoolId
        && c.studentId === filter.studentId
        && (!filter.examId || c.examId === filter.examId)
        && (!filter.termId || c.termId === filter.termId)
        && (!filter.academicYearId || c.academicYearId === filter.academicYearId)
        && (!filter.status || c.status === filter.status)
        && (filter.isTerminalExam === undefined || c.isTerminalExam === filter.isTerminalExam)
        && (filter.isActive === undefined || c.isActive === filter.isActive))
      .sort((a, b) => a.gsi1sk.localeCompare(b.gsi1sk));
    const from = decodeOffset(cursor, 'offset');
    const to = from + limit;
    const hasMore = to < matching.length;
    return {
      items: (await withPositions(this.dynamoDBClient, client, context.tenantId, matching.slice(from, to)))
        .map((e) => resultCardEntityToDto(e)),
      lastEvaluatedKey: hasMore ? encodeKey({ offset: to }) : undefined,
      hasMore,
    };
  }

  // ==========================================================================
  // UPDATE — conduct + remark (A.4.4)
  // ==========================================================================

  async updateConduct(
    cardId: string,
    enrollmentId: string,
    dto: UpdateResultCardConductDto,
    context: RequestContext,
    schoolId?: string,
    expectedVersion?: number,
  ): Promise<ResultCardResponseDto> {
    return this.patchOperatorField(
      cardId,
      enrollmentId,
      context,
      schoolId,
      (entity) => {
        entity.conduct = dto.conduct;
      },
      'conduct',
      expectedVersion,
    );
  }

  async updateRemark(
    cardId: string,
    enrollmentId: string,
    dto: UpdateResultCardRemarkDto,
    context: RequestContext,
    schoolId?: string,
    expectedVersion?: number,
  ): Promise<ResultCardResponseDto> {
    return this.patchOperatorField(
      cardId,
      enrollmentId,
      context,
      schoolId,
      (entity) => {
        entity.classTeacherRemark = dto.classTeacherRemark;
      },
      'classTeacherRemark',
      expectedVersion,
    );
  }

  /**
   * Internal helper shared by updateConduct + updateRemark. Reads,
   * guards against published cards, applies the mutator, writes,
   * publishes a `ResultCardUpdated` event, returns the DTO.
   */
  private async patchOperatorField(
    cardId: string,
    enrollmentId: string,
    context: RequestContext,
    schoolId: string | undefined,
    mutator: (entity: ResultCard) => void,
    fieldName: string,
    expectedVersion?: number,
  ): Promise<ResultCardResponseDto> {
    this.logger.debug(`patch ${fieldName}: cardId=${cardId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const entity = await this.dynamoDBClient.getItem<ResultCard>(
      client,
      context.tenantId,
      EntityKeyBuilder.resultCard(enrollmentId, cardId),
    );
    if (!entity || !entity.isActive || !isAtCheckedSchool(entity, schoolId, context)) {
      throw new NotFoundException({
        errorCode: 'RESULT_CARD_NOT_FOUND',
        message: `ResultCard ${cardId} for enrollment ${enrollmentId} not found`,
      });
    }
    if (entity.status === 'published') {
      throw new ConflictException({
        errorCode: 'RESULT_LOCKED',
        message: `ResultCard ${cardId} is published and cannot be modified`,
      });
    }
    assertExpectedVersion(entity, expectedVersion);
    const guard = versionGuard(entity);

    mutator(entity);
    entity.updatedAt = new Date().toISOString();
    entity.updatedBy = context.userId;
    entity.version = (entity.version ?? 1) + 1;

    await this.saveDraftCard(client, entity, guard, context, 'RESULT_LOCKED', `ResultCard ${cardId} is published and cannot be modified`);

    this.eventsService
      .publishResultCardUpdated(
        context.tenantId,
        cardId,
        entity.enrollmentId,
        entity.schoolId,
        entity.examId,
        [fieldName],
      )
      .catch((err) =>
        this.logger.error(
          `Failed to publish ResultCardUpdated event for ${cardId}`,
          err,
        ),
      );

    return this.withReadPositions(resultCardEntityToDto(entity), context);
  }

  // ==========================================================================
  // PUBLISH (A.4.5 state machine — single irreversible transition)
  // ==========================================================================

  async publishResultCard(
    cardId: string,
    enrollmentId: string,
    dto: ResultCardPublishDto,
    context: RequestContext,
    // #2381 — the scheduled publish runs on the worker's own client (no operator token).
    systemClient?: DynamoDBDocumentClient,
    schoolId?: string,
    expectedVersion?: number,
    // The bulk publish reads the term once for every card.
    termAttendance?: Map<string, ResultCardAttendanceDto>,
  ): Promise<ResultCardResponseDto> {
    const client = systemClient ?? await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    this.logger.debug(`publishResultCard: cardId=${cardId}`);

    const entity = await this.dynamoDBClient.getItem<ResultCard>(
      client,
      context.tenantId,
      EntityKeyBuilder.resultCard(enrollmentId, cardId),
    );
    if (!entity || !entity.isActive || !isAtCheckedSchool(entity, schoolId, context)) {
      throw new NotFoundException({
        errorCode: 'RESULT_CARD_NOT_FOUND',
        message: `ResultCard ${cardId} for enrollment ${enrollmentId} not found`,
      });
    }

    if (entity.status === 'published') {
      throw new ConflictException({
        errorCode: 'RESULT_ALREADY_PUBLISHED',
        message: `ResultCard ${cardId} is already published`,
      });
    }
    // status is 'draft' by elimination (V1 only has 2 states)
    assertExpectedVersion(entity, expectedVersion);
    const guard = versionGuard(entity);

    const attendance = (termAttendance ?? await this.attendanceFor([entity], context, client))?.get(entity.studentId);
    if (attendance) entity.attendance = attendance;
    const gradingKey = await this.gradingKeyFor(entity, client, context);
    if (gradingKey) entity.gradingKey = gradingKey;

    const now = new Date().toISOString();
    entity.status = 'published';
    entity.publishedAt = now;
    entity.publishedBy = context.userId;
    entity.updatedAt = now;
    entity.updatedBy = context.userId;
    entity.version = (entity.version ?? 1) + 1;

    await this.saveDraftCard(client, entity, guard, context, 'RESULT_ALREADY_PUBLISHED', `ResultCard ${cardId} is already published`);

    // Emit `result.published` per shared-types resultPublishedSchema —
    // C.9.5 cross-year handoff consumes `isTerminal`.
    this.eventsService
      .publishResultPublished(
        context.tenantId,
        cardId,
        entity.enrollmentId,
        entity.schoolId,
        entity.termId,
        entity.examId,
        entity.isTerminalExam,
        now,
        dto.notes,
      )
      .catch((err) =>
        this.logger.error(
          `Failed to publish ResultPublished event for ${cardId}`,
          err,
        ),
      );

    // Sprint D.2.9 — synchronous in-process trigger of the cross-year
    // handoff. Non-terminal exams early-return inside the handler; the
    // handler also swallows its own errors, so this call NEVER fails
    // the publish path. Tracked so Lambda drains it before freezing (#459).
    void trackPendingWork(
      this.transitionHandler.handleResultPublished({
        tenantId: context.tenantId,
        cardId,
        enrollmentId: entity.enrollmentId,
        schoolId: entity.schoolId,
        termId: entity.termId,
        examId: entity.examId,
        isTerminal: entity.isTerminalExam,
      }),
    );

    return resultCardEntityToDto(entity);
  }

  /**
   * Publishes every draft card of an exam through the single-card path, so
   * each card still emits its event and drives the cross-year handoff. Cards
   * already published are skipped; a card that fails is reported, not thrown.
   */
  async publishExamCards(
    dto: BulkPublishResultCardsDto,
    context: RequestContext,
    systemClient?: DynamoDBDocumentClient,
    // Read with the operator's token when the publish time was set.
    scheduledBasis?: TermAttendanceBasis,
  ): Promise<BulkPublishResultCardsResponseDto> {
    const client = systemClient ?? await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const exam = await this.dynamoDBClient.getItem<Exam>(
      client, context.tenantId, EntityKeyBuilder.exam(dto.schoolId, dto.examId),
    );
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ errorCode: 'EXAM_NOT_FOUND', message: `Exam ${dto.examId} not found in school ${dto.schoolId}` });
    }
    const cards = await queryEveryPage<ResultCard>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<ResultCard>(
        client, 'GSI3', `exam#${dto.examId}`, 'result-card#', 'begins_with',
        'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const live = cards.filter((c) => c.isActive !== false);
    const draft = live.filter((c) => c.status === 'draft');
    const out: BulkPublishResultCardsResponseDto = {
      examId: dto.examId,
      published: 0,
      alreadyPublished: live.length - draft.length,
      failed: [],
    };
    const attendance = await this.attendanceFor(draft, context, client, scheduledBasis);
    for (let i = 0; i < draft.length; i += 5) {
      await Promise.all(draft.slice(i, i + 5).map(async (card) => {
        // A save that lands while its card is being published is kept: the card is read again and then published.
        for (let attempt = 1; ; attempt++) {
          try {
            await this.publishResultCard(card.cardId, card.enrollmentId, { notes: dto.notes }, context, systemClient, dto.schoolId, ...((attendance ? [undefined, attendance] : []) as [number?, Map<string, ResultCardAttendanceDto>?]));
            out.published++;
          } catch (err) {
            const response = (err as { response?: { errorCode?: string; code?: string } }).response;
            const code = response?.errorCode ?? response?.code ?? 'RESULT_PUBLISH_FAILED';
            if (code === VERSION_CONFLICT && attempt < 3) continue;
            if (code === 'RESULT_ALREADY_PUBLISHED') out.alreadyPublished++;
            else out.failed.push({ cardId: card.cardId, errorCode: code });
          }
          return;
        }
      }));
    }
    return out;
  }

  /**
   * `acadCardAttendance`: what to keep on the cards of one exam as they are
   * published. Undefined when off, or when a scheduled publish has no term
   * read from when its time was set. A failed read never holds results back.
   */
  private async attendanceFor(
    cards: ResultCard[], context: RequestContext, client: DynamoDBDocumentClient, scheduledBasis?: TermAttendanceBasis,
  ): Promise<Map<string, ResultCardAttendanceDto> | undefined> {
    const [first] = cards;
    if (!this.attendanceService || !first || !(context.jwtToken || scheduledBasis)) return undefined;
    if (!(await academicFlagOn('acadCardAttendance', context.tenantId))) return undefined;
    try {
      const basis = scheduledBasis ?? await this.attendanceService.termBasis(first.schoolId, first.academicYearId, first.termId, context);
      if (!basis) return new Map();
      return await this.attendanceService.termAttendance(
        basis, first.schoolId, first.academicYearId, cards.map((c) => c.studentId), context, client,
      );
    } catch (err) {
      this.logger.warn(`Published without attendance for exam ${first.examId}: ${(err as Error).message}`);
      return new Map();
    }
  }

  /** `acadCardAttendance`, too: the bands the card was graded with, if the policy is still as it was then. */
  private async gradingKeyFor(card: ResultCard, client: DynamoDBDocumentClient, context: RequestContext): Promise<ResultCardGradingKeyDto | undefined> {
    if (!card.gradingPolicyId || !(await academicFlagOn('acadCardAttendance', context.tenantId))) return undefined;
    try {
      const policy = await this.dynamoDBClient.getItem<GradingPolicyEntity>(
        client, context.tenantId, EntityKeyBuilder.gradingPolicy(card.schoolId, card.gradingPolicyId),
      );
      const letterGrades = policy?.letterGrades;
      if (!policy || !letterGrades?.length || policy.updatedAt > card.createdAt) return undefined;
      return {
        schemeType: policy.schemeType ?? 'letter_gpa',
        letterGrades,
        ...(policy.divisions?.length && { divisions: policy.divisions }),
      };
    } catch (err) {
      this.logger.warn(`Published without a grading key for card ${card.cardId}: ${(err as Error).message}`);
      return undefined;
    }
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  /**
   * The one write of an existing card. It lands only on the draft that was read, so a save made
   * meanwhile is never overwritten and a published card never returns to draft.
   */
  private async saveDraftCard(
    client: DynamoDBDocumentClient,
    entity: ResultCard,
    guard: VersionGuard,
    context: RequestContext,
    publishedCode: string,
    publishedMessage: string,
  ): Promise<void> {
    try {
      await this.dynamoDBClient.putItem(
        client,
        entity,
        withGuard('#status = :draft', guard),
        { '#status': 'status', '#version': 'version' },
        { ':draft': 'draft', ...guard.values },
      );
    } catch (err) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      const stored = await this.dynamoDBClient.getItem<ResultCard>(client, context.tenantId, entity.entityKey, true);
      if (stored?.status === 'published') {
        throw new ConflictException({ errorCode: publishedCode, message: publishedMessage });
      }
      versionConflictOr(err, guard);
    }
  }

  /**
   * The reply to a write, with positions as a read would show them. The write
   * stands, so a failed position read answers with the stored figures. Not used
   * inside bulk publish, which would read the exam once per card.
   */
  async withReadPositions(card: ResultCardResponseDto, context: RequestContext): Promise<ResultCardResponseDto> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const [positioned] = await withPositions(this.dynamoDBClient, client, context.tenantId, [card as unknown as ResultCard]);
      return positioned as unknown as ResultCardResponseDto;
    } catch (err) {
      this.logger.warn(`positions not read for card ${card.cardId}: ${(err as Error).message}`);
      return card;
    }
  }

  /**
   * Build a DDB FilterExpression covering filter fields not already
   * baked into the chosen index PK / SK begins_with. `status` is a DDB
   * reserved word so we use `#status` (mapped via attribute names).
   */
  private buildFilterExpression(filter: ResultCardFilterDto): string | undefined {
    const parts: string[] = [];
    if (filter.termId) parts.push('termId = :termId');
    if (filter.academicYearId) parts.push('academicYearId = :academicYearId');
    if (filter.status) parts.push('#status = :status');
    if (filter.studentId) parts.push('studentId = :studentId');
    if (filter.isTerminalExam !== undefined) parts.push('isTerminalExam = :isTerminalExam');
    if (filter.isActive !== undefined) parts.push('isActive = :isActive');
    if (filter.schoolId) parts.push('schoolId = :schoolId');
    return parts.length > 0 ? parts.join(' AND ') : undefined;
  }

  private buildFilterValues(
    filter: ResultCardFilterDto,
  ): Record<string, unknown> | undefined {
    const out: Record<string, unknown> = {};
    if (filter.termId) out[':termId'] = filter.termId;
    if (filter.academicYearId) out[':academicYearId'] = filter.academicYearId;
    if (filter.status) out[':status'] = filter.status;
    if (filter.studentId) out[':studentId'] = filter.studentId;
    if (filter.isTerminalExam !== undefined) out[':isTerminalExam'] = filter.isTerminalExam;
    if (filter.isActive !== undefined) out[':isActive'] = filter.isActive;
    if (filter.schoolId) out[':schoolId'] = filter.schoolId;
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /**
   * Map DDB reserved-word workaround when `status` is in the filter.
   */
  private buildFilterNames(
    filter: ResultCardFilterDto,
  ): Record<string, string> | undefined {
    if (filter.status) return { '#status': 'status' };
    return undefined;
  }

  /**
   * Decode base64-encoded LastEvaluatedKey cursor for DDB pagination.
   * Mirrors the encoding done by `DynamoDBClientService.queryGSI`.
   */
  private decodeCursor(cursor?: string): Record<string, unknown> | undefined {
    if (!cursor) return undefined;
    try {
      return JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
    } catch {
      // Malformed cursor — caller can retry from the beginning
      return undefined;
    }
  }

}

/** A caller that says which version it read is refused when the card has moved on. */
function assertExpectedVersion(card: ResultCard, expectedVersion: number | undefined): void {
  if (expectedVersion !== undefined && expectedVersion !== (card.version ?? 1)) {
    throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
  }
}
