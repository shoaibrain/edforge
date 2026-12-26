/**
 * ExamScores Service — Sprint A.3.7 + A.3.9
 *
 * Per-student per-ExamCourse score CRUD + bulk-write chunked at 100 per
 * DDB TransactWriteItems limit. ExamScore is keyed by enrollmentId
 * (binding field; invariant 3) so cross-year promotion (D.2.10) doesn't
 * break score history.
 *
 * **Upsert (B10):** one live row per (examCourseId, enrollmentId). A new row
 * takes a deterministic id derived from that pair, so a concurrent second
 * create collides on `attribute_not_exists` instead of duplicating; an
 * existing row (including a legacy random-id row) is updated in place.
 *
 * **Bulk idempotency:** a re-POST whose correlationId already covers exactly
 * the submitted pairs is a no-op; anything else upserts, so a retry of a
 * partly written request converges.
 *
 * @see docs/pilot-greenlight/a3-sprint-plan.md §4 A.3.7 + A.3.9
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { examScoreIdFor } from './exam-score-id';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, encodeKey, flaggedRefusal, gsiItemKey, queryEveryPage, queryMatches, academicFlag } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { DataScopeService } from '../common/services/data-scope.service';
import {
  ExamScore,
  createExamScoreEntity,
} from '../common/entities/exam-score.entity';
import { ExamCourse } from '../common/entities/exam-course.entity';
import { Exam } from '../common/entities/exam.entity';
import { Enrollment } from '../common/entities/enrollment.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateExamScoreDto,
  UpdateExamScoreDto,
  BulkExamScoreDto,
  BulkExamScoreResponseDto,
  ExamScoreResponseDto,
  EXAM_SCORE_BULK_CHUNK_SIZE,
} from '@aibrains/shared-types';
import { examScoreEntityToDto } from '../common/mappers/exam-score.mapper';
import { acceptsScoreWrites, isExamTombstoned } from './exam-state-machine';
import { ScoreSheetsService, scoreSheetsOn, type ScoreSheetGate } from './score-sheets/score-sheets.service';
import { markOf, scoreVersionConflict } from './score-sheets/score-sheet.rules';
import type { ExamScoreHistoryEntity } from './score-sheets/score-sheet.entity';
import type { ExamScoreSource } from '@aibrains/shared-types';

/**
 * Validate P1.5b per-component marks against the course's component split.
 * No-op when the subject is single-component (no `componentScores`). When
 * present: every code must be a declared component, each mark ≤ its fullMarks,
 * and Σ marks === rawScore (rawScore is the rolled-up subject total).
 */
function validateComponentScores(
  rawScore: number,
  componentScores: Record<string, number> | undefined,
  examCourse: ExamCourse,
): void {
  if (!componentScores) return;
  const components = examCourse.components ?? [];
  if (components.length === 0) {
    throw new BadRequestException({
      errorCode: 'COMPONENT_SCORES_NOT_ALLOWED',
      message: 'componentScores supplied but ExamCourse has no components defined',
    });
  }
  const byCode = new Map(components.map((c) => [c.code, c]));
  let sum = 0;
  for (const [code, mark] of Object.entries(componentScores)) {
    const comp = byCode.get(code);
    if (!comp) {
      throw new BadRequestException({
        errorCode: 'UNKNOWN_COMPONENT',
        message: `componentScores references unknown component '${code}'`,
      });
    }
    if (mark > comp.fullMarks) {
      throw new BadRequestException({
        errorCode: 'COMPONENT_SCORE_EXCEEDS_MAX',
        message: `component '${code}' mark (${mark}) exceeds its fullMarks (${comp.fullMarks})`,
      });
    }
    sum += mark;
  }
  if (sum !== rawScore) {
    throw new BadRequestException({
      errorCode: 'COMPONENT_SUM_MISMATCH',
      message: `componentScores sum (${sum}) must equal rawScore (${rawScore})`,
    });
  }
}

/** A mark for a student whose grade the exam does not cover is refused (an exam with no grade list covers every grade). */
function assertEnrollmentsInExamGrades(exam: { gradeLevels?: string[] }, enrollments: Array<Pick<Enrollment, 'gradeLevel' | 'studentId'> | undefined>): void {
  const grades = exam.gradeLevels ?? [];
  if (grades.length === 0) return;
  const outside = enrollments.filter((e): e is Pick<Enrollment, 'gradeLevel' | 'studentId'> => !!e && !!e.gradeLevel && !grades.includes(e.gradeLevel));
  if (outside.length > 0) {
    throw new BadRequestException({
      errorCode: 'SCORE_STUDENT_NOT_IN_EXAM_GRADE',
      message: `${outside.length} mark(s) are for students whose grade is not in this exam's grades [${grades.join(', ')}]`,
      examGradeLevels: grades,
    });
  }
}

export { examScoreIdFor };

const isLive = (row: ExamScore): boolean => row.isActive !== false;
const LIVE_FILTER = '(attribute_not_exists(isActive) OR isActive = :live)';
const pairKey = (examCourseId: string, enrollmentId: string): string => `${examCourseId}#${enrollmentId}`;

/** Of the rows for one pair, the one reads and writes treat as the score: the newest, then the highest version. */
export function newestExamScore<T extends Pick<ExamScore, 'updatedAt' | 'version'>>(rows: T[]): T | undefined {
  return [...rows].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || (b.version ?? 0) - (a.version ?? 0))[0];
}

const outOfScope = (): ForbiddenException => new ForbiddenException({
  errorCode: 'EXAM_SCORE_OUT_OF_SCOPE',
  message: 'Scores can be entered and read only for students in your own sections of this course',
});

type Visible = ((row: Pick<ExamScore, 'examCourseId' | 'studentId'>) => boolean) | null;

interface ScoreFields {
  rawScore: number;
  componentScores?: Record<string, number>;
  notTaking?: boolean;
  correlationId?: string;
  /** #2380 — written while acadScoreSheets is on. */
  source?: ExamScoreSource;
}

/** #2380 — a version-conditioned write that failed: a concurrent edit or create. */
function conditionFailed(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | null;
  return e?.name === 'ConditionalCheckFailedException' || !!e?.CancellationReasons?.some((r) => r?.Code === 'ConditionalCheckFailed');
}

const versionRequired = (): BadRequestException => new BadRequestException({
  code: 'SCORE_EXPECTED_VERSION_REQUIRED',
  message: 'Send the version of the mark you read (expectedVersion)',
});

@Injectable()
export class ExamScoresService {
  private readonly logger = new Logger(ExamScoresService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly dataScope: DataScopeService,
    private readonly sheets?: ScoreSheetsService,
  ) {}

  /** #2380 — whether score sheets gate this tenant's writes. */
  private async sheetsOn(context: RequestContext): Promise<boolean> {
    return !!this.sheets && (await scoreSheetsOn(context.tenantId));
  }

  // ============================================================================
  // SINGLE SCORE WRITE (upsert)
  // ============================================================================

  async recordScore(
    examId: string,
    schoolId: string,
    dto: CreateExamScoreDto,
    context: RequestContext,
  ): Promise<ExamScoreResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const examCourse = await this.dynamoDBClient.getItem<ExamCourse>(
      client,
      context.tenantId,
      EntityKeyBuilder.examCourse(examId, dto.examCourseId),
    );
    if (!examCourse || examCourse.schoolId !== schoolId) {
      throw new NotFoundException({
        errorCode: 'EXAM_COURSE_NOT_FOUND',
        message: `ExamCourse ${dto.examCourseId} not found in exam ${examId}`,
      });
    }

    const exam = await this.writableExam(client, context, schoolId, examId, 'record scores');

    const notTaking = dto.notTaking === true;
    const rawScore = notTaking ? 0 : dto.rawScore ?? 0;
    const componentScores = notTaking ? undefined : dto.componentScores;
    if (rawScore > examCourse.maxMarks) {
      throw new BadRequestException({
        errorCode: 'SCORE_EXCEEDS_MAX',
        message: `rawScore (${rawScore}) exceeds ExamCourse.maxMarks (${examCourse.maxMarks})`,
      });
    }
    validateComponentScores(rawScore, componentScores, examCourse);

    const enrollments = await this.resolveEnrollments(
      client, context, schoolId, exam.academicYearId, [dto.enrollmentId],
    );
    const enrollment = enrollments.get(dto.enrollmentId);
    const studentId = enrollment?.studentId ?? 'unknown';
    assertEnrollmentsInExamGrades(exam, [enrollment]);

    const visible = await this.visibility(client, context, schoolId, examId);
    if (visible && !visible({ examCourseId: dto.examCourseId, studentId })) throw outOfScope();

    const fields: ScoreFields = { rawScore, componentScores, notTaking, correlationId: dto.correlationId };
    const rows = await this.pairRows(client, context.tenantId, schoolId, examId, dto.examCourseId, dto.enrollmentId);
    const current = newestExamScore(rows.filter(isLive));
    const sheetsOn = await this.sheetsOn(context);
    if (sheetsOn) {
      // The writer names the version read; none means it saw no mark.
      const ownRetry = !!current && !!dto.correlationId && current.correlationId === dto.correlationId;
      if (!ownRetry && current?.version !== dto.expectedVersion) throw scoreVersionConflict(current, dto.expectedVersion);
      const gate = await this.sheets!.gate(client, context, schoolId, exam, [examCourse]);
      gate.assertWritable(examCourse, studentId, current ? markOf(current) : undefined, { rawScore, componentScores, notTaking, isActive: true });
      fields.source = dto.source ?? 'typed';
    }
    if (current) {
      const updated = await this.applyUpdate(client, context, current, fields, false, sheetsOn);
      this.publishUpdated(context, updated, ['rawScore', 'componentScores', 'notTaking']);
      return examScoreEntityToDto(updated);
    }

    const now = new Date().toISOString();
    const examScoreId = examScoreIdFor(examId, dto.examCourseId, dto.enrollmentId);
    const entity = createExamScoreEntity(
      context.tenantId,
      examScoreId,
      examId,
      dto.examCourseId,
      dto.enrollmentId,
      schoolId,
      {
        studentId,
        academicYearId: enrollment?.academicYearId ?? exam.academicYearId,
        termId: exam.termId,
        rawScore,
        componentScores,
        ...(notTaking && { notTaking: true }),
        status: 'entered',
        enteredBy: context.userId,
        enteredAt: now,
        correlationId: dto.correlationId,
        ...(fields.source && { source: fields.source }),
        isActive: true,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      },
    );

    try {
      if (sheetsOn) {
        await this.dynamoDBClient.transactWrite(client, [
          { Put: { TableName: this.dynamoDBClient.getTableName(), Item: { ...entity } as Record<string, unknown>, ConditionExpression: 'attribute_not_exists(entityKey)' } },
          this.sheets!.historyItem(context, entity, 'recorded', now),
        ]);
      } else {
        await this.dynamoDBClient.putItem(client, entity, 'attribute_not_exists(entityKey)');
      }
    } catch (err) {
      if (sheetsOn ? !conditionFailed(err) : (err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      // A concurrent create won, or a deleted row holds the id: update that row instead.
      const holder = await this.dynamoDBClient.getItem<ExamScore>(client, context.tenantId, entity.entityKey, true);
      if (!holder) throw err;
      // #2380 — with sheets on, a mark someone else just entered is never overwritten.
      if (sheetsOn && isLive(holder)) throw scoreVersionConflict(holder, dto.expectedVersion);
      const updated = await this.applyUpdate(client, context, holder, fields, !isLive(holder), sheetsOn);
      this.publishUpdated(context, updated, ['rawScore', 'componentScores', 'notTaking']);
      return examScoreEntityToDto(updated);
    }

    this.eventsService.publishExamScoreRecorded(
      context.tenantId,
      examScoreId,
      examId,
      dto.examCourseId,
      dto.enrollmentId,
      schoolId,
      rawScore,
    ).catch(err => this.logger.error('Failed to publish ExamScoreRecorded event', err));

    return examScoreEntityToDto(entity);
  }

  // ============================================================================
  // GET SINGLE
  // ============================================================================

  async getScore(
    examId: string,
    examScoreId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<ExamScoreResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const es = await this.liveScore(client, context, schoolId, examId, examScoreId);
    const visible = await this.visibility(client, context, schoolId, examId);
    if (visible && !visible(es)) throw outOfScope();
    return examScoreEntityToDto(es);
  }

  // ============================================================================
  // LIST (school-scoped, key-condition by paper — B27)
  // ============================================================================

  /**
   * List the live ExamScores of an exam in a school. The paper (and the
   * enrollment, when both are given) is part of the GSI1 sort key, so a
   * paper's page is read by key condition and never comes back short because
   * of other papers' rows; the only filter is the soft-delete flag, and pages
   * are filled past it.
   */
  async listScoresInSchool(
    examId: string,
    schoolId: string,
    context: RequestContext,
    filters?: {
      examCourseId?: string;
      enrollmentId?: string;
    },
    limit: number = 100,
    cursor?: string,
  ): Promise<PaginatedResult<ExamScoreResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const pk = `tenant#${context.tenantId}#school#${schoolId}`;

    let sk = `exam-score#${examId}#`;
    let op: 'eq' | 'begins_with' = 'begins_with';
    let filter = LIVE_FILTER;
    const values: Record<string, unknown> = { ':live': true };
    if (filters?.examCourseId && filters.enrollmentId) {
      sk = `exam-score#${examId}#${filters.examCourseId}#${filters.enrollmentId}`;
      op = 'eq';
    } else if (filters?.examCourseId) {
      sk = `exam-score#${examId}#${filters.examCourseId}#`;
    } else if (filters?.enrollmentId) {
      filter = `${LIVE_FILTER} AND enrollmentId = :enrollmentId`;
      values[':enrollmentId'] = filters.enrollmentId;
    }

    const visible = await this.visibility(client, context, schoolId, examId);
    const page = await queryMatches<ExamScore>({
      read: async (startKey, pageSize) => {
        const r = await this.dynamoDBClient.queryGSI<ExamScore>(
          client, 'GSI1', pk, sk, op, filter, values, undefined, pageSize, true, startKey,
        );
        return { items: visible ? r.items.filter(visible) : r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      },
      keyOf: (item) => gsiItemKey('GSI1', item),
      limit,
      startKey: decodeKey(cursor),
    });

    return {
      items: page.items.map(examScoreEntityToDto),
      lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
      hasMore: page.hasMore,
    };
  }

  // ============================================================================
  // UPDATE SINGLE
  // ============================================================================

  async updateScore(
    examId: string,
    examScoreId: string,
    schoolId: string,
    dto: UpdateExamScoreDto,
    context: RequestContext,
  ): Promise<ExamScoreResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.liveScore(client, context, schoolId, examId, examScoreId);
    const exam = await this.writableExam(client, context, schoolId, examId, 'update scores');

    // Entering marks on a not-taking score takes it back.
    const notTaking = dto.notTaking ?? (dto.rawScore !== undefined ? false : existing.notTaking === true);
    if (!notTaking && existing.notTaking && dto.rawScore === undefined) {
      throw new BadRequestException({ errorCode: 'SCORE_REQUIRED', message: 'rawScore is required to mark a not-taking paper as taken' });
    }
    const rawScore = notTaking ? 0 : dto.rawScore ?? existing.rawScore;
    const componentScores = notTaking ? undefined : dto.componentScores ?? existing.componentScores;
    const examCourse = await this.dynamoDBClient.getItem<ExamCourse>(
      client,
      context.tenantId,
      EntityKeyBuilder.examCourse(examId, existing.examCourseId),
    );
    if (examCourse) {
      if (rawScore > examCourse.maxMarks) {
        throw new BadRequestException({
          errorCode: 'SCORE_EXCEEDS_MAX',
          message: `rawScore (${rawScore}) exceeds ExamCourse.maxMarks (${examCourse.maxMarks})`,
        });
      }
      validateComponentScores(rawScore, componentScores, examCourse);
    }

    const visible = await this.visibility(client, context, schoolId, examId);
    if (visible && !visible(existing)) throw outOfScope();

    const fields: ScoreFields = { rawScore, componentScores, notTaking };
    const sheetsOn = await this.sheetsOn(context);
    if (sheetsOn) {
      if (dto.expectedVersion === undefined) throw versionRequired();
      if (dto.expectedVersion !== existing.version) throw scoreVersionConflict(existing, dto.expectedVersion);
      if (examCourse) {
        const gate = await this.sheets!.gate(client, context, schoolId, exam, [examCourse]);
        gate.assertWritable(examCourse, existing.studentId, markOf(existing), { rawScore, componentScores, notTaking, isActive: true });
      }
      fields.source = 'typed';
    } else if (dto.expectedVersion !== undefined && dto.expectedVersion !== existing.version) {
      throw scoreVersionConflict(existing, dto.expectedVersion);
    }

    const updated = await this.applyUpdate(client, context, existing, fields, false, sheetsOn);
    this.publishUpdated(context, updated, Object.keys(dto));
    return examScoreEntityToDto(updated);
  }

  // ============================================================================
  // DELETE SINGLE (soft — B10)
  // ============================================================================

  async deleteScore(
    examId: string,
    examScoreId: string,
    schoolId: string,
    context: RequestContext,
    expectedVersion?: number,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.liveScore(client, context, schoolId, examId, examScoreId);
    if (existing.status === 'locked') throw this.scoreLocked(examScoreId);
    const exam = await this.writableExam(client, context, schoolId, examId, 'delete scores');
    const visible = await this.visibility(client, context, schoolId, examId);
    if (visible && !visible(existing)) throw outOfScope();

    const now = new Date().toISOString();
    const update = 'SET isActive = :false, deletedAt = :now, deletedBy = :by, updatedAt = :now, updatedBy = :by, version = version + :inc';
    const values = { ':false': false, ':now': now, ':by': context.userId, ':inc': 1, ':currentVersion': existing.version };
    const sheetsOn = await this.sheetsOn(context);
    if (!sheetsOn && expectedVersion !== undefined && expectedVersion !== existing.version) throw scoreVersionConflict(existing, expectedVersion);
    if (sheetsOn) {
      if (expectedVersion === undefined) throw versionRequired();
      if (expectedVersion !== existing.version) throw scoreVersionConflict(existing, expectedVersion);
      const examCourse = await this.dynamoDBClient.getItem<ExamCourse>(client, context.tenantId, EntityKeyBuilder.examCourse(examId, existing.examCourseId));
      if (examCourse) (await this.sheets!.gate(client, context, schoolId, exam, [examCourse])).assertWritable(examCourse, existing.studentId, markOf(existing), null);
      try {
        await this.dynamoDBClient.transactWrite(client, [
          { Update: { TableName: this.dynamoDBClient.getTableName(), Key: { tenantId: context.tenantId, entityKey: existing.entityKey }, UpdateExpression: update, ExpressionAttributeValues: values, ConditionExpression: 'version = :currentVersion' } },
          this.sheets!.historyItem(context, { ...existing, isActive: false, version: existing.version + 1 }, 'deleted', now),
        ]);
      } catch (err) {
        if (!conditionFailed(err)) throw err;
        throw scoreVersionConflict(await this.dynamoDBClient.getItem<ExamScore>(client, context.tenantId, existing.entityKey, true) ?? undefined, expectedVersion);
      }
      this.publishUpdated(context, existing, ['isActive']);
      return;
    }
    await this.dynamoDBClient.updateItem<ExamScore>(
      client,
      context.tenantId,
      existing.entityKey,
      update,
      values,
      'version = :currentVersion',
    );
    this.publishUpdated(context, existing, ['isActive']);
  }

  // ============================================================================
  // BULK WRITE (A.3.9, upsert — B10)
  // ============================================================================

  async recordBulk(
    examId: string,
    schoolId: string,
    dto: BulkExamScoreDto,
    context: RequestContext,
  ): Promise<BulkExamScoreResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const exam = await this.writableExam(client, context, schoolId, examId, 'bulk-record scores');

    const seen = new Set<string>();
    for (const s of dto.scores) {
      const key = pairKey(s.examCourseId, s.enrollmentId);
      if (seen.has(key)) {
        throw new BadRequestException({
          errorCode: 'EXAM_SCORE_DUPLICATE_IN_REQUEST',
          message: `The request names examCourseId ${s.examCourseId} and enrollmentId ${s.enrollmentId} more than once`,
        });
      }
      seen.add(key);
    }

    // Every live score of the exam in the school, by key condition on the exam.
    const allRows = await this.gsiEveryPage<ExamScore>(
      client, 'GSI1', `tenant#${context.tenantId}#school#${schoolId}`, `exam-score#${examId}#`,
    );
    const liveRows = allRows.filter(isLive);

    // Idempotency: the correlationId already covers exactly these pairs.
    const prior = liveRows.filter((p) => p.correlationId === dto.correlationId);
    const priorPairs = new Set(prior.map((p) => pairKey(p.examCourseId, p.enrollmentId)));
    if (prior.length > 0 && prior.length === dto.scores.length && dto.scores.every((sc) => priorPairs.has(pairKey(sc.examCourseId, sc.enrollmentId)))) {
      this.logger.log(`recordBulk: idempotent re-write detected (correlationId=${dto.correlationId}, count=${prior.length})`);
      return {
        correlationId: dto.correlationId,
        examId,
        totalScores: dto.scores.length,
        totalCreated: 0,
        totalUpdated: 0,
        totalSkipped: prior.length,
        totalFailed: 0,
        chunks: [{ chunkIndex: 0, chunkSize: prior.length, status: 'idempotent_skip' }],
        alreadyProcessed: true,
      };
    }

    const examCourses = await this.gsiEveryPage<ExamCourse>(client, 'GSI2', `exam#${examId}`, 'course#');
    const examCourseById = new Map(examCourses.map(ec => [ec.examCourseId, ec]));
    for (const s of dto.scores) {
      const ec = examCourseById.get(s.examCourseId);
      if (!ec) {
        throw new NotFoundException({
          errorCode: 'EXAM_COURSE_NOT_FOUND',
          message: `ExamCourse ${s.examCourseId} not found in exam ${examId}`,
        });
      }
      if (s.notTaking) continue;
      const rawScore = s.rawScore ?? 0;
      if (rawScore > ec.maxMarks) {
        throw new BadRequestException({
          errorCode: 'SCORE_EXCEEDS_MAX',
          message: `Score ${rawScore} exceeds maxMarks ${ec.maxMarks} for ExamCourse ${s.examCourseId}`,
        });
      }
      validateComponentScores(rawScore, s.componentScores, ec);
    }

    const enrollments = await this.resolveEnrollments(
      client, context, schoolId, exam.academicYearId, dto.scores.map((sc) => sc.enrollmentId),
    );

    assertEnrollmentsInExamGrades(exam, dto.scores.map((sc) => enrollments.get(sc.enrollmentId)));

    const visible = this.visibleFor(await this.dataScope.resolveScope(context.userId, schoolId, context), examCourses);
    if (visible) {
      const outside = dto.scores.filter((s) => !visible({ examCourseId: s.examCourseId, studentId: enrollments.get(s.enrollmentId)?.studentId ?? 'unknown' }));
      if (outside.length > 0) throw outOfScope();
    }

    const liveByPair = new Map<string, ExamScore>();
    for (const row of liveRows) {
      const key = pairKey(row.examCourseId, row.enrollmentId);
      const held = liveByPair.get(key);
      liveByPair.set(key, held ? newestExamScore([held, row])! : row);
    }
    const byId = new Map(allRows.map((row) => [row.examScoreId, row]));

    // #2380 — with score sheets on: every mark names the version read, every
    // sheet it touches is entering, and each write keeps a history row.
    const sheetsOn = await this.sheetsOn(context);
    if (sheetsOn) {
      const conflicts = dto.scores.flatMap((s) => {
        const live = liveByPair.get(pairKey(s.examCourseId, s.enrollmentId));
        const ownRetry = !!live && live.correlationId === dto.correlationId;
        return !ownRetry && live?.version !== s.expectedVersion ? [{ s, live }] : [];
      });
      if (conflicts.length > 0) {
        const first = scoreVersionConflict(conflicts[0].live, conflicts[0].s.expectedVersion).getResponse() as Record<string, unknown>;
        throw new ConflictException({
          ...first,
          message: `${conflicts.length} mark(s) were changed by someone else after you read them; reload the sheet`,
          meta: {
            ...(first.meta as Record<string, unknown>),
            conflicts: conflicts.slice(0, 50).map(({ s, live }) => ({
              examCourseId: s.examCourseId,
              enrollmentId: s.enrollmentId,
              expectedVersion: s.expectedVersion ?? null,
              currentVersion: live?.version ?? null,
              updatedBy: live?.updatedBy ?? null,
              updatedAt: live?.updatedAt ?? null,
            })),
          },
        });
      }
      const gate: ScoreSheetGate = await this.sheets!.gate(client, context, schoolId, exam, examCourses);
      for (const s of dto.scores) {
        const live = liveByPair.get(pairKey(s.examCourseId, s.enrollmentId));
        const notTaking = s.notTaking === true;
        gate.assertWritable(
          examCourseById.get(s.examCourseId)!,
          enrollments.get(s.enrollmentId)?.studentId ?? live?.studentId ?? 'unknown',
          live ? markOf(live) : undefined,
          { rawScore: notTaking ? 0 : s.rawScore ?? 0, componentScores: notTaking ? undefined : s.componentScores, notTaking, isActive: true },
        );
      }
    }
    // A history row per mark halves what fits in one transaction.
    const chunkSize = sheetsOn ? EXAM_SCORE_BULK_CHUNK_SIZE / 2 : EXAM_SCORE_BULK_CHUNK_SIZE;

    const now = new Date().toISOString();
    const tableName = this.dynamoDBClient.getTableName();
    const chunks: BulkExamScoreResponseDto['chunks'] = [];
    let totalCreated = 0;
    let totalUpdated = 0;
    let totalFailed = 0;

    for (let i = 0; i < dto.scores.length; i += chunkSize) {
      const chunkScores = dto.scores.slice(i, i + chunkSize);
      const chunkIndex = i / chunkSize;
      let created = 0;
      let updated = 0;

      const transactItems = chunkScores.flatMap(s => {
        const notTaking = s.notTaking === true;
        const fields: ScoreFields = {
          rawScore: notTaking ? 0 : s.rawScore ?? 0,
          componentScores: notTaking ? undefined : s.componentScores,
          notTaking,
          correlationId: dto.correlationId,
          ...(sheetsOn && { source: dto.source ?? 'typed' }),
        };
        const deterministicId = examScoreIdFor(examId, s.examCourseId, s.enrollmentId);
        const target = liveByPair.get(pairKey(s.examCourseId, s.enrollmentId)) ?? byId.get(deterministicId);
        if (target) {
          if (target.status === 'locked') throw this.scoreLocked(target.examScoreId);
          updated++;
          const update = { Update: { TableName: tableName, ...this.updateInput(context, target, fields, !isLive(target), now) } };
          if (!sheetsOn) return [update];
          const after = this.afterUpdate(context, target, fields, !isLive(target), now);
          return [update, this.sheets!.historyItem(context, after, historyAction(target, after), now)];
        }
        created++;
        const entity = createExamScoreEntity(
          context.tenantId,
          deterministicId,
          examId,
          s.examCourseId,
          s.enrollmentId,
          schoolId,
          {
            studentId: enrollments.get(s.enrollmentId)?.studentId ?? 'unknown',
            academicYearId: exam.academicYearId,
            termId: exam.termId,
            rawScore: fields.rawScore,
            componentScores: fields.componentScores,
            ...(notTaking && { notTaking: true }),
            status: 'entered',
            enteredBy: context.userId,
            enteredAt: now,
            correlationId: dto.correlationId,
            ...(fields.source && { source: fields.source }),
            isActive: true,
            createdAt: now,
            createdBy: context.userId,
            updatedAt: now,
            updatedBy: context.userId,
            version: 1,
          },
        );
        const put = {
          Put: {
            TableName: tableName,
            Item: { ...entity } as Record<string, unknown>,
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        };
        return sheetsOn ? [put, this.sheets!.historyItem(context, entity, 'recorded', now)] : [put];
      });

      try {
        await this.dynamoDBClient.transactWrite(client, transactItems);
        totalCreated += created;
        totalUpdated += updated;
        chunks.push({ chunkIndex, chunkSize: chunkScores.length, status: 'ok' });

        this.eventsService.publishExamScoresBulkRecorded(
          context.tenantId,
          examId,
          schoolId,
          dto.correlationId,
          chunkIndex,
          chunkScores.length,
        ).catch(err => this.logger.error(`Failed to publish ExamScoresBulkRecorded event for chunk ${chunkIndex}`, err));
      } catch (err: any) {
        totalFailed += chunkScores.length;
        chunks.push({
          chunkIndex,
          chunkSize: chunkScores.length,
          status: 'failed',
          failureReason: err?.message ?? String(err),
        });
        this.logger.error(`recordBulk chunk ${chunkIndex} failed`, err);
      }
    }

    return {
      correlationId: dto.correlationId,
      examId,
      totalScores: dto.scores.length,
      totalCreated,
      totalUpdated,
      totalSkipped: 0,
      totalFailed,
      chunks,
      alreadyProcessed: false,
    };
  }

  // ============================================================================
  // HELPERS
  // ============================================================================

  /** The exam in this school, live and accepting score writes. */
  private async writableExam(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    examId: string,
    verb: string,
  ): Promise<Exam> {
    const exam = await this.dynamoDBClient.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam) {
      throw new NotFoundException(`Exam ${examId} not found`);
    }
    if (isExamTombstoned(exam)) {
      throw new ConflictException({
        errorCode: 'EXAM_TOMBSTONED',
        message: `Cannot ${verb} on a deleted exam (examId=${examId})`,
      });
    }
    if (exam.status === 'draft') {
      throw new ConflictException({
        errorCode: 'EXAM_NOT_SCHEDULED',
        message: `Cannot ${verb} while exam.status=draft (transition to scheduled first)`,
        currentStatus: exam.status,
      });
    }
    if (!acceptsScoreWrites(exam.status)) {
      throw new ConflictException({
        errorCode: 'EXAM_LOCKED',
        message: `Cannot ${verb} while exam.status=${exam.status}`,
        currentStatus: exam.status,
      });
    }
    return exam;
  }

  /** A live score of this exam in this school; anything else is 404. */
  private async liveScore(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    examId: string,
    examScoreId: string,
  ): Promise<ExamScore> {
    const es = await this.dynamoDBClient.getItem<ExamScore>(client, context.tenantId, EntityKeyBuilder.examScore(examId, examScoreId));
    if (!es || es.schoolId !== schoolId || !isLive(es)) {
      throw new NotFoundException(`ExamScore ${examScoreId} not found`);
    }
    return es;
  }

  /** Every row (live or deleted) stored for one (examCourseId, enrollmentId). */
  private pairRows(
    client: DynamoDBDocumentClient,
    tenantId: string,
    schoolId: string,
    examId: string,
    examCourseId: string,
    enrollmentId: string,
  ): Promise<ExamScore[]> {
    return queryEveryPage<ExamScore>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<ExamScore>(
        client, 'GSI1', `tenant#${tenantId}#school#${schoolId}`, `exam-score#${examId}#${examCourseId}#${enrollmentId}`,
        'eq', undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  /**
   * The rows a caller may see and write, or null for school-wide access. A
   * teacher (D1) reaches a paper only for the students of their own sections
   * of that paper's course.
   */
  private async visibility(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    examId: string,
  ): Promise<Visible> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'school') return null;
    const examCourses = await this.gsiEveryPage<ExamCourse>(client, 'GSI2', `exam#${examId}`, 'course#');
    return this.visibleFor(scope, examCourses);
  }

  private visibleFor(scope: Awaited<ReturnType<DataScopeService['resolveScope']>>, examCourses: ExamCourse[]): Visible {
    if (scope.type === 'school') return null;
    const studentsByCourse = new Map<string, Set<string>>();
    for (const section of scope.type === 'section' ? scope.sections ?? [] : []) {
      if (!section.courseId) continue;
      const set = studentsByCourse.get(section.courseId) ?? new Set<string>();
      for (const id of section.studentIds) set.add(id);
      studentsByCourse.set(section.courseId, set);
    }
    const courseOf = new Map(examCourses.map((ec) => [ec.examCourseId, ec.courseId]));
    return (row) => {
      const courseId = courseOf.get(row.examCourseId);
      return !!courseId && !!studentsByCourse.get(courseId)?.has(row.studentId);
    };
  }

  private scoreLocked(examScoreId: string): ConflictException {
    return new ConflictException({
      errorCode: 'SCORE_LOCKED',
      message: `ExamScore ${examScoreId} is locked (parent exam closed)`,
    });
  }

  private updateInput(context: RequestContext, row: ExamScore, fields: ScoreFields, revive: boolean, now: string) {
    const set = ['rawScore = :rawScore', 'updatedAt = :now', 'updatedBy = :by', 'version = version + :inc'];
    const remove: string[] = [];
    const values: Record<string, unknown> = {
      ':rawScore': fields.rawScore, ':now': now, ':by': context.userId, ':inc': 1, ':currentVersion': row.version,
    };
    if (fields.componentScores) {
      set.push('componentScores = :componentScores');
      values[':componentScores'] = fields.componentScores;
    } else {
      remove.push('componentScores');
    }
    if (fields.notTaking) {
      set.push('notTaking = :notTaking');
      values[':notTaking'] = true;
    } else {
      remove.push('notTaking');
    }
    if (fields.correlationId) {
      set.push('correlationId = :correlationId');
      values[':correlationId'] = fields.correlationId;
    }
    if (fields.source) {
      set.push('#source = :source');
      values[':source'] = fields.source;
    }
    if (revive) {
      set.push('isActive = :live', 'enteredBy = :by', 'enteredAt = :now');
      values[':live'] = true;
      remove.push('deletedAt', 'deletedBy');
    }
    return {
      Key: { tenantId: context.tenantId, entityKey: row.entityKey },
      UpdateExpression: `SET ${set.join(', ')}${remove.length ? ` REMOVE ${remove.join(', ')}` : ''}`,
      ConditionExpression: 'version = :currentVersion',
      ExpressionAttributeValues: values,
      ...(fields.source && { ExpressionAttributeNames: { '#source': 'source' } }),
    };
  }

  /** #2380 — the row as an update leaves it, for its history row. */
  private afterUpdate(context: RequestContext, row: ExamScore, fields: ScoreFields, revive: boolean, now: string): ExamScore {
    const after: ExamScore = {
      ...row,
      rawScore: fields.rawScore,
      componentScores: fields.componentScores,
      notTaking: fields.notTaking ? true : undefined,
      ...(fields.correlationId && { correlationId: fields.correlationId }),
      ...(fields.source && { source: fields.source }),
      updatedAt: now,
      updatedBy: context.userId,
      version: row.version + 1,
    };
    if (!fields.componentScores) delete after.componentScores;
    if (!fields.notTaking) delete after.notTaking;
    if (revive) {
      Object.assign(after, { isActive: true, enteredBy: context.userId, enteredAt: now });
      delete after.deletedAt;
      delete after.deletedBy;
    }
    return after;
  }

  private async applyUpdate(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    row: ExamScore,
    fields: ScoreFields,
    revive: boolean,
    withHistory = false,
  ): Promise<ExamScore> {
    if (row.status === 'locked') throw this.scoreLocked(row.examScoreId);
    const now = new Date().toISOString();
    const input = this.updateInput(context, row, fields, revive, now);
    if (withHistory) {
      // #2380 — the change and its history row commit together; a lost race is a 409, never an overwrite.
      const after = this.afterUpdate(context, row, fields, revive, now);
      try {
        await this.dynamoDBClient.transactWrite(client, [
          { Update: { TableName: this.dynamoDBClient.getTableName(), ...input } },
          this.sheets!.historyItem(context, after, historyAction(row, after), now),
        ]);
      } catch (err) {
        if (!conditionFailed(err)) throw err;
        const current = await this.dynamoDBClient.getItem<ExamScore>(client, context.tenantId, row.entityKey, true);
        throw scoreVersionConflict(current ?? undefined, row.version);
      }
      return after;
    }
    return this.dynamoDBClient.updateItem<ExamScore>(
      client,
      context.tenantId,
      row.entityKey,
      input.UpdateExpression,
      input.ExpressionAttributeValues,
      input.ConditionExpression,
    );
  }

  private publishUpdated(context: RequestContext, row: ExamScore, fields: string[]): void {
    this.eventsService.publishExamScoreUpdated(
      context.tenantId,
      row.examScoreId,
      row.examId,
      row.schoolId,
      fields,
    ).catch(err => this.logger.error('Failed to publish ExamScoreUpdated event', err));
  }

  /**
   * The enrollments of `ids` in the school and year (StudentSchoolAssociation),
   * from every page of the year's enrollment rows. An unresolved id is refused
   * under `acadExamScoreEnrollment=enforce` (404 EXAM_SCORE_ENROLLMENT_NOT_FOUND);
   * warn logs and counts it; off keeps the placeholder student.
   */
  private async resolveEnrollments(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
    ids: string[],
  ): Promise<Map<string, Enrollment>> {
    const wanted = new Set(ids);
    const rows = await this.gsiEveryPage<Enrollment>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${academicYearId}#`,
    );
    const found = new Map(rows.filter((e) => wanted.has(e.enrollmentId)).map((e) => [e.enrollmentId, e]));
    const missing = [...wanted].filter((id) => !found.has(id));
    if (missing.length === 0) return found;
    const mode = await academicFlag('acadExamScoreEnrollment', context.tenantId);
    this.logger.warn(`exam score: ${missing.length} enrollment(s) not in school ${schoolId} year ${academicYearId} mode=${mode}`);
    if (flaggedRefusal(mode, 'AcadExamScoreEnrollmentMissing', { service: 'academics' })) {
      throw new NotFoundException({
        code: 'EXAM_SCORE_ENROLLMENT_NOT_FOUND',
        message: `${missing.length} enrollment(s) are not in this exam's school and academic year.`,
        meta: { enrollmentIds: missing.slice(0, 50), academicYearId },
      });
    }
    return found;
  }

  private gsiEveryPage<T>(
    client: DynamoDBDocumentClient,
    index: string,
    pk: string,
    skPrefix: string,
    filter?: string,
    values?: Record<string, unknown>,
  ): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(
        client, index, pk, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}

function historyAction(before: ExamScore, after: ExamScore): ExamScoreHistoryEntity['action'] {
  return before.isActive === false && after.isActive !== false ? 'restored' : 'updated';
}
