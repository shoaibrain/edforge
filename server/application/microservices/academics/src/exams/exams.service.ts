/**
 * Exams Service — Sprint A.3.5 + A.3.8
 *
 * Term-end Exam CRUD + state-machine lifecycle. The Exam entity is the
 * Ed-Fi `Assessment` analogue (Core; archetype-blind). Per-archetype
 * narrowing of valid `examType` values happens at validation time via
 * `archetypeDefaults[archetype].examPattern` (read from TenantMetadataReader).
 *
 * @see docs/pilot-greenlight/a3-sprint-plan.md §4 A.3.5 + A.3.8
 */

import {
  Injectable,
  Logger,
  Optional,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { ExamProgressService } from './exam-progress.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { ResultCard } from '../common/entities/result-card.entity';
import { readRun, RESULT_RUN_OPEN } from '../results/publish-run';
import type { ExamScore } from '../common/entities/exam-score.entity';
import { type ExamCourse, examCourseSchoolGsi1pk } from '../common/entities/exam-course.entity';
import { decodeKey, forEachQueryPage, localIsoDate, queryEveryPage, asked } from '@app/common-utils';
import {
  Exam,
  createExamEntity,
  refreshExamGsi2sk,
  refreshExamGsi1sk,
} from '../common/entities/exam.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateExamDto,
  UpdateExamDto,
  ExamResponseDto,
  ExamStatusTransitionDto,
  getArchetypeDefaults,
  examPatternKeySchema,
  type ExamPatternKey,
} from '@aibrains/shared-types';
import { examEntityToDto } from '../common/mappers/exam.mapper';
import { examSetupWarnings, type ExamSetupWarning } from './exam-setup-warnings';
import {
  validateTransition,
  isExamTombstoned,
} from './exam-state-machine';

const RESULT_CARD_COUNT_CONCURRENCY = 5;
/** Reads one exam list page may take to find `limit` rows past the filter. */
const MAX_LIST_READS = 25;

@Injectable()
export class ExamsService {
  private readonly logger = new Logger(ExamsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly tenantMetadataReader: TenantMetadataReaderService,
    @Optional() private readonly audit?: AcademicAuditService,
    @Optional() private readonly progressService?: ExamProgressService,
  ) {}

  // ============================================================================
  // CREATE
  // ============================================================================

  async createExam(dto: CreateExamDto, context: RequestContext): Promise<ExamResponseDto> {
    this.logger.debug(`createExam: schoolId=${dto.schoolId} examType=${dto.examType}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Fetch school once: validates existence AND yields enabledGradeLevels
    // for the ELS.1 grade-level allowlist check below.
    const school = await this.fetchSchoolOrThrow(dto.schoolId, context);

    // ELS.1 — each entry in dto.gradeLevels must be in the school's
    // enabledGradeLevels (Phase-1 canonical set). Catches operator typos
    // ('Grade 2' vs '2') and prevents cross-school code reuse.
    this.assertGradeLevelsInSchool(dto.gradeLevels, school.enabledGradeLevels, dto.schoolId);

    if (dto.gradingPolicyId) await this.assertGradingPolicyUsable(client, dto.schoolId, dto.gradingPolicyId, context);

    // Validate examType ∈ archetypeDefaults[archetype].examPattern.
    // Archetype-blind in service code; the per-archetype narrowing is
    // data-driven from archetypeDefaults table.
    await this.assertExamTypeAllowedForArchetype(context.tenantId, dto.examType);

    // CF-04 — exam dates must fall inside their term.
    await this.assertExamDatesWithinTerm(
      dto.schoolId,
      dto.academicYearId,
      dto.termId,
      dto.startDate,
      dto.endDate,
      context,
    );

    const now = new Date().toISOString();
    const examId = uuid();

    const exam = createExamEntity(context.tenantId, examId, dto.schoolId, {
      examName: dto.examName,
      academicYearId: dto.academicYearId,
      termId: dto.termId,
      examType: dto.examType,
      startDate: dto.startDate,
      endDate: dto.endDate,
      status: 'draft',
      gradeLevels: dto.gradeLevels,
      ...(dto.gradingPolicyId && { gradingPolicyId: dto.gradingPolicyId }),
      description: dto.description,
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });

    await this.dynamoDBClient.putItem(client, exam);

    this.eventsService.publishExamCreated(
      context.tenantId,
      examId,
      dto.schoolId,
      dto.academicYearId,
      dto.termId,
      dto.examName,
      dto.examType,
    ).catch(err => this.logger.error('Failed to publish ExamCreated event', err));

    const warnings = await this.setupWarnings(exam, context);
    return { ...examEntityToDto(exam), ...(warnings.length > 0 && { warnings }) };
  }

  /**
   * #1869 — advice, never a block: duplicate name, overlapping dates, a Final outside the last term.
   * One lean read of the year's active exams (drafts count as peers); a failed lookup returns no warnings.
   * A Final exam costs one extra grading-periods read.
   */
  private async setupWarnings(
    exam: Pick<Exam, 'examId' | 'schoolId' | 'academicYearId' | 'termId' | 'examName' | 'examType' | 'startDate' | 'endDate' | 'gradeLevels'>,
    context: RequestContext,
  ): Promise<ExamSetupWarning[]> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const [others, terms] = await Promise.all([
        queryEveryPage<Exam>(async (startKey, limit) => {
          const page = await this.dynamoDBClient.queryGSI<Exam>(
            client,
            'GSI1',
            `tenant#${context.tenantId}#school#${exam.schoolId}`,
            'exam#',
            'begins_with',
            'academicYearId = :academicYearId AND isActive = :isActive',
            { ':academicYearId': exam.academicYearId, ':isActive': true },
            undefined,
            limit,
            true,
            startKey,
          );
          return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
        }),
        exam.examType === 'final' && exam.academicYearId && typeof this.identityClient?.getGradingPeriods === 'function'
          ? this.identityClient.getGradingPeriods(exam.schoolId, exam.academicYearId, context)
          : Promise.resolve(null),
      ]);
      return examSetupWarnings({
        exam,
        others,
        examType: exam.examType,
        termId: exam.termId,
        terms,
      });
    } catch (err) {
      this.logger.warn(`setup warnings unavailable: ${(err as Error).message}`);
      return [];
    }
  }

  // ============================================================================
  // READ
  // ============================================================================

  async getExam(examId: string, schoolId: string, context: RequestContext): Promise<ExamResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const exam = await this.dynamoDBClient.getItem<Exam>(
      client,
      context.tenantId,
      EntityKeyBuilder.exam(schoolId, examId),
    );
    if (!exam) {
      throw new NotFoundException(`Exam ${examId} not found`);
    }
    // #1927: a draft is private to the staff who set exams up, so it reads as missing.
    if (exam.status === 'draft' && !(await this.canSeeDrafts(schoolId, context))) {
      throw new NotFoundException(`Exam ${examId} not found`);
    }
    return examEntityToDto(exam);
  }

  /** #1928 — the policy must be an active policy of this school. */
  private async assertGradingPolicyUsable(client: any, schoolId: string, policyId: string, context: RequestContext): Promise<void> {
    const policy = await this.dynamoDBClient.getItem<{ isActive?: boolean }>(
      client,
      context.tenantId,
      EntityKeyBuilder.gradingPolicy(schoolId, policyId),
    );
    if (!policy || policy.isActive === false) {
      throw new BadRequestException({
        errorCode: 'EXAM_GRADING_POLICY_INVALID',
        message: `Grading policy ${policyId} is not an active policy of this school`,
      });
    }
  }

  private async canSeeDrafts(schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    if (typeof this.identityClient?.checkPermission !== 'function') return false;
    const decision = asked(await this.identityClient.checkPermission(context.userId, 'exams', 'create', schoolId, context));
    return !!decision?.allowed;
  }

  async listExams(
    schoolId: string,
    context: RequestContext,
    limit: number = 50,
    cursor?: string,
    filters?: {
      academicYearId?: string;
      termId?: string;
      examType?: string;
      status?: string;
      isActive?: boolean;
      progress?: boolean;
    },
  ): Promise<PaginatedResult<ExamResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    let exclusiveStartKey: Record<string, any> | undefined;
    if (cursor) {
      try {
        exclusiveStartKey = JSON.parse(Buffer.from(cursor, 'base64').toString());
      } catch {
        // Invalid cursor, ignore
      }
    }

    const filterParts: string[] = [];
    const expressionValues: Record<string, any> = {};

    if (filters?.academicYearId) {
      filterParts.push('academicYearId = :academicYearId');
      expressionValues[':academicYearId'] = filters.academicYearId;
    }
    if (filters?.termId) {
      filterParts.push('termId = :termId');
      expressionValues[':termId'] = filters.termId;
    }
    if (filters?.examType) {
      filterParts.push('examType = :examType');
      expressionValues[':examType'] = filters.examType;
    }
    if (filters?.status) {
      filterParts.push('#status = :status');
      expressionValues[':status'] = filters.status;
    }
    // Default to active-only so operators never see soft-deleted tombstones in
    // the list (and can't resurrect one by editing it). An explicit
    // `isActive=false` still works for an admin "show deleted" view. Every exam
    // row carries `isActive` (createExamEntity sets it), so the filter never
    // drops a legacy active row.
    const effectiveIsActive = filters?.isActive ?? true;
    filterParts.push('isActive = :isActive');
    expressionValues[':isActive'] = effectiveIsActive;

    // #1923: a draft is private to the staff who set exams up. The hide is part of
    // the query filter, so the read loop below still fills the page (#1914).
    const seeDrafts = await this.canSeeDrafts(schoolId, context);
    if (!seeDrafts) {
      filterParts.push('#status <> :draftStatus');
      expressionValues[':draftStatus'] = 'draft';
    }

    const expressionNames: Record<string, string> | undefined = filters?.status || !seeDrafts
      ? { '#status': 'status' }
      : undefined;

    // #1914: DynamoDB applies `Limit` before the filter, so a small page can read
    // only rows the filter drops. Keep reading until `limit` matches are in hand
    // or the partition ends; each read asks for what is still missing, so the
    // key returned always sits right after the last row handed back.
    const result: { items: Exam[]; lastEvaluatedKey?: string; hasMore: boolean } = { items: [], hasMore: false };
    let startKey = exclusiveStartKey;
    for (let round = 0; round < MAX_LIST_READS; round++) {
      const page = await this.dynamoDBClient.queryGSI<Exam>(
        client,
        'GSI1',
        `tenant#${context.tenantId}#school#${schoolId}`,
        'exam#',
        'begins_with',
        filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
        Object.keys(expressionValues).length > 0 ? expressionValues : undefined,
        expressionNames,
        limit - result.items.length,
        true,
        startKey,
      );
      result.items.push(...page.items);
      result.lastEvaluatedKey = page.lastEvaluatedKey;
      result.hasMore = page.hasMore;
      if (!page.hasMore || result.items.length >= limit) break;
      startKey = JSON.parse(Buffer.from(page.lastEvaluatedKey!, 'base64').toString());
    }

    const [papers, cards, progress] = await Promise.all([
      this.papersByExam(client, context.tenantId, schoolId, result.items),
      this.resultCardsByExam(client, result.items),
      filters?.progress && this.progressService
        ? this.progressService.progressByExam(client, context, result.items.filter((e) => e.status !== 'draft'))
        : undefined,
    ]);
    return {
      items: result.items.map((exam) => {
        const card = cards.get(exam.examId);
        const marks = progress?.get(exam.examId);
        return {
          ...examEntityToDto(exam),
          ...(marks && { papersMarked: marks.papersMarked, marksLeft: marks.marksLeft }),
          ...(papers && { papersTotal: papers.get(exam.examId) ?? 0 }),
          ...(card && { resultCardsDraftCount: card.draft, resultCardsPublishedCount: card.published }),
        };
      }),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * #1612 — how many papers each exam has: one school-wide read of the
   * exam-course rows (GSI1 `exam-course#` prefix), not one per exam. Left out
   * (undefined) when the read fails.
   */
  private async papersByExam(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    schoolId: string,
    exams: Exam[],
  ): Promise<Map<string, number> | undefined> {
    if (exams.length === 0) return new Map();
    try {
      const rows = await queryEveryPage<Pick<ExamCourse, 'examId'>>(async (startKey, limit) => {
        const page = await this.dynamoDBClient.queryGSI<ExamCourse>(
          client, 'GSI1', examCourseSchoolGsi1pk(tenantId, schoolId), 'exam-course#', 'begins_with',
          undefined, undefined, undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      });
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.examId, (counts.get(row.examId) ?? 0) + 1);
      return counts;
    } catch (err) {
      this.logger.warn(`listExams: papers of school ${schoolId} unavailable; papersTotal left out: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Live result cards by status for each exam whose results are generated:
   * one exam-scoped read each (GSI3, every page, status and isActive only),
   * a few at a time. An exam whose read fails is left out.
   */
  private async resultCardsByExam(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    exams: Exam[],
  ): Promise<Map<string, { draft: number; published: number }>> {
    const generated = exams.filter((e) => e.resultGenerationStatus === 'generated');
    const counts = new Map<string, { draft: number; published: number }>();
    for (let i = 0; i < generated.length; i += RESULT_CARD_COUNT_CONCURRENCY) {
      await Promise.all(generated.slice(i, i + RESULT_CARD_COUNT_CONCURRENCY).map(async ({ examId }) => {
        try {
          const tally = { draft: 0, published: 0 };
          const byRun = new Map<string, number>();
          await forEachQueryPage<Pick<ResultCard, 'status' | 'isActive' | 'publishRunId'>>(async (startKey, limit) => {
            const page = await client.send(new QueryCommand({
              TableName: this.dynamoDBClient.getTableName(),
              IndexName: 'GSI3',
              KeyConditionExpression: 'gsi3pk = :pk AND begins_with(gsi3sk, :sk)',
              ExpressionAttributeValues: { ':pk': `exam#${examId}`, ':sk': 'result-card#' },
              ExpressionAttributeNames: { '#status': 'status' },
              ProjectionExpression: '#status, isActive, publishRunId',
              Limit: limit,
              ExclusiveStartKey: startKey,
            }));
            return { items: (page.Items ?? []) as Array<Pick<ResultCard, 'status' | 'isActive' | 'publishRunId'>>, lastEvaluatedKey: page.LastEvaluatedKey };
          }, (items) => {
            for (const c of items) {
              if (c.isActive === false || (c.status !== 'draft' && c.status !== 'published')) continue;
              tally[c.status]++;
              if (c.status === 'published' && c.publishRunId) byRun.set(c.publishRunId, (byRun.get(c.publishRunId) ?? 0) + 1);
            }
          });
          if (byRun.size) {
            const exam = generated.find((e) => e.examId === examId)!;
            const run = await readRun(this.dynamoDBClient, client, exam.tenantId, exam.schoolId, examId);
            const unreleased = run && run.state !== 'released' ? byRun.get(run.runId) ?? 0 : 0;
            tally.published -= unreleased;
            tally.draft += unreleased;
          }
          counts.set(examId, tally);
        } catch (err) {
          this.logger.warn(`listExams: result cards of exam ${examId} unavailable; counts left out: ${(err as Error).message}`);
        }
      }));
    }
    return counts;
  }

  // ============================================================================
  // UPDATE (generic PATCH; status transitions use transitionStatus)
  // ============================================================================

  async updateExam(
    examId: string,
    schoolId: string,
    dto: UpdateExamDto,
    context: RequestContext,
  ): Promise<ExamResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.exam(schoolId, examId);

    const existing = await this.dynamoDBClient.getItem<Exam>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) {
      throw new NotFoundException(`Exam ${examId} not found`);
    }
    if (isExamTombstoned(existing)) {
      throw new ConflictException({
        errorCode: 'EXAM_TOMBSTONED',
        message: `Cannot modify a deleted exam (examId=${examId})`,
      });
    }

    // examType validation if changed
    if (dto.examType && dto.examType !== existing.examType) {
      await this.assertExamTypeAllowedForArchetype(context.tenantId, dto.examType);
    }

    // ELS.1 — gradeLevels are mutable only while exam.status === 'draft',
    // mirroring examType. Once scheduled or later, exam-courses and scores
    // are bound to the existing grade scope; changing it would invalidate
    // already-attached subjects/scores. Compare value-by-value so an
    // idempotent PATCH carrying the existing array doesn't 409 spuriously.
    if (dto.gradeLevels !== undefined) {
      const prev = existing.gradeLevels ?? [];
      const next = dto.gradeLevels;
      const unchanged =
        prev.length === next.length && prev.every((v, i) => v === next[i]);
      if (!unchanged) {
        if (existing.status !== 'draft') {
          throw new ConflictException({
            errorCode: 'EXAM_LOCKED',
            message: `gradeLevels cannot be changed while exam.status=${existing.status} (mutable only in draft)`,
            currentStatus: existing.status,
          });
        }
        // Validate the new set against the school's enabledGradeLevels.
        const school = await this.fetchSchoolOrThrow(schoolId, context);
        this.assertGradeLevelsInSchool(next, school.enabledGradeLevels, schoolId);
      }
    }

    // #1928 — the grading policy is editable only before marks are final.
    if (dto.gradingPolicyId !== undefined && (dto.gradingPolicyId ?? null) !== (existing.gradingPolicyId ?? null)) {
      if (existing.status !== 'draft' && existing.status !== 'scheduled') {
        throw new ConflictException({
          errorCode: 'EXAM_LOCKED',
          message: `gradingPolicyId cannot be changed while exam.status=${existing.status} (mutable only in draft or scheduled)`,
          currentStatus: existing.status,
        });
      }
      if (dto.gradingPolicyId) await this.assertGradingPolicyUsable(client, schoolId, dto.gradingPolicyId, context);
    }

    // startDate/endDate consistency: combine new+existing
    const startDate = dto.startDate ?? existing.startDate;
    const endDate = dto.endDate ?? existing.endDate;
    if (new Date(startDate).getTime() > new Date(endDate).getTime()) {
      throw new BadRequestException('startDate must be on or before endDate');
    }

    if (dto.startDate !== undefined || dto.endDate !== undefined) {
      await this.assertExamDatesWithinTerm(
        schoolId,
        existing.academicYearId,
        existing.termId,
        startDate,
        endDate,
        context,
      );
      await this.assertSittingsWithinDates(client, context.tenantId, examId, startDate, endDate);
    }

    const now = new Date().toISOString();
    const updateParts: string[] = [
      'updatedAt = :updatedAt',
      'updatedBy = :updatedBy',
      'version = version + :inc',
    ];
    const expressionValues: Record<string, any> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
      ':currentVersion': existing.version,
    };

    const fields: Array<keyof UpdateExamDto> = ['examName', 'examType', 'gradeLevels', 'gradingPolicyId', 'startDate', 'endDate', 'description'];
    for (const f of fields) {
      const v = dto[f];
      if (v !== undefined) {
        updateParts.push(`${f} = :${f}`);
        expressionValues[`:${f}`] = v;
      }
    }

    // Refresh GSI2SK if startDate changed (status unchanged on generic PATCH).
    if (dto.startDate) {
      updateParts.push('gsi2sk = :gsi2sk');
      expressionValues[':gsi2sk'] = refreshExamGsi2sk(existing.status, dto.startDate);
    }

    // Refresh GSI1SK if examName changed — it embeds examName.toUpperCase(),
    // so a rename without this leaves list-by-name queries on the stale value.
    if (dto.examName) {
      updateParts.push('gsi1sk = :gsi1sk');
      expressionValues[':gsi1sk'] = refreshExamGsi1sk(
        existing.academicYearId,
        existing.termId,
        dto.examName,
      );
    }

    const updated = await this.dynamoDBClient.updateItem<Exam>(
      client,
      context.tenantId,
      entityKey,
      `SET ${updateParts.join(', ')}`,
      expressionValues,
      'version = :currentVersion',
    );

    this.eventsService.publishExamUpdated(
      context.tenantId,
      examId,
      schoolId,
      Object.keys(dto),
    ).catch(err => this.logger.error('Failed to publish ExamUpdated event', err));

    const touched = (['examName', 'examType', 'gradeLevels', 'startDate', 'endDate'] as const).some((f) => dto[f] !== undefined);
    const warnings = touched ? await this.setupWarnings(updated, context) : [];
    return { ...examEntityToDto(updated), ...(warnings.length > 0 && { warnings }) };
  }

  // ============================================================================
  // STATUS TRANSITION (A.3.8)
  // ============================================================================

  async transitionStatus(
    examId: string,
    schoolId: string,
    dto: ExamStatusTransitionDto,
    context: RequestContext,
  ): Promise<ExamResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.exam(schoolId, examId);

    const existing = await this.dynamoDBClient.getItem<Exam>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) {
      throw new NotFoundException(`Exam ${examId} not found`);
    }
    if (isExamTombstoned(existing)) {
      throw new ConflictException({
        errorCode: 'EXAM_TOMBSTONED',
        message: `Cannot transition a deleted exam (examId=${examId})`,
      });
    }

    const result = validateTransition(existing.status, dto.targetStatus);

    if (result.isNoOp) {
      // Idempotent: target === current. No write, no audit, no event.
      this.logger.log(`transitionStatus: no-op (already at ${existing.status}) examId=${examId}`);
      return examEntityToDto(existing);
    }

    if (!result.valid) {
      throw new ConflictException({
        errorCode: 'EXAM_STATE_INVALID_TRANSITION',
        message: result.reason,
        currentStatus: existing.status,
        targetStatus: dto.targetStatus,
      });
    }

    const closeOverride = dto.targetStatus === 'closed' ? await this.closeOverrideReason(existing, dto, context) : undefined;
    if ((dto.targetStatus === 'closed' || dto.targetStatus === 'published') && !dto.acknowledgeMissingMarks && this.progressService) {
      const marksLeft = await this.progressService.schoolMarksLeft(context, existing);
      if (marksLeft) {
        throw new ConflictException({
          errorCode: 'EXAM_MARKS_MISSING',
          message: `${marksLeft} mark(s) are not entered; enter them or mark the student absent, or acknowledge to continue`,
          marksLeft,
        });
      }
    }
    if (dto.targetStatus === 'published') {
      const run = await readRun(this.dynamoDBClient, client, context.tenantId, existing.schoolId, examId);
      if (run?.state === 'open') {
        throw new ConflictException({ errorCode: RESULT_RUN_OPEN, message: 'The report cards are still being published' });
      }
      if (run?.state === 'held') {
        throw new ConflictException({ errorCode: 'RESULTS_HELD', message: 'Some report cards could not be published, so none went to families' });
      }
    }

    if (dto.targetStatus === 'published' && !dto.acknowledgeIncompleteRemarks) {
      const missingRemarksCount = await this.countCardsMissingRemarks(client, context.tenantId, examId);
      if (missingRemarksCount > 0) {
        throw new ConflictException({
          errorCode: 'EXAM_PUBLISH_INCOMPLETE_REMARKS',
          message: `${missingRemarksCount} result card(s) have no class-teacher remark or conduct; acknowledge to publish anyway`,
          missingRemarksCount,
        });
      }
    }

    const now = new Date().toISOString();
    // P1c — closing an exam kicks off result generation; mark it pending so the
    // FE shows "results pending" until the result-batch Lambda writes the cards
    // and flips this to generated/failed. (Other transitions don't touch it.)
    const closing = dto.targetStatus === 'closed';
    const setClauses = [
      '#status = :status',
      'gsi2sk = :gsi2sk',
      'updatedAt = :updatedAt',
      'updatedBy = :updatedBy',
      'version = version + :inc',
    ];
    const values: Record<string, unknown> = {
      ':status': dto.targetStatus,
      ':gsi2sk': refreshExamGsi2sk(dto.targetStatus, existing.startDate),
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
      ':currentVersion': existing.version,
    };
    if (closing) {
      setClauses.push('resultGenerationStatus = :rgs');
      values[':rgs'] = 'pending';
    }
    if (dto.targetStatus === 'published') {
      setClauses.push('publishedAt = :publishedAt');
      values[':publishedAt'] = now;
    }
    const updateExpression = `SET ${setClauses.join(', ')}`;
    const updated = closeOverride
      ? await this.closeWithAudit(client, context, existing, entityKey, updateExpression, values, closeOverride)
      : await this.dynamoDBClient.updateItem<Exam>(
        client,
        context.tenantId,
        entityKey,
        updateExpression,
        values,
        'version = :currentVersion',
        { '#status': 'status' },
      );

    this.eventsService.publishExamStatusTransitioned(
      context.tenantId,
      examId,
      schoolId,
      existing.status,
      dto.targetStatus,
      dto.notes,
    ).catch(err => this.logger.error('Failed to publish ExamStatusTransitioned event', err));

    return examEntityToDto(updated);
  }

  /** EXM-1 — the override reason when an exam closes before its endDate (tenant zone), else undefined. */
  private async closeOverrideReason(exam: Exam, dto: ExamStatusTransitionDto, context: RequestContext): Promise<string | undefined> {
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context));
    if (today >= exam.endDate) return undefined;
    if (!dto.overrideReason) {
      throw new ConflictException({
        errorCode: 'EXAM_CLOSE_BEFORE_END_DATE',
        message: `The exam ends on ${exam.endDate}; give an overrideReason (10+ characters) to close it early`,
        endDate: exam.endDate,
      });
    }
    return dto.overrideReason;
  }

  private async closeWithAudit(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    exam: Exam,
    entityKey: string,
    updateExpression: string,
    values: Record<string, unknown>,
    reason: string,
  ): Promise<Exam> {
    if (!this.audit) throw new Error('ExamsService: AcademicAuditService is not provided');
    await this.audit.commit(client, context, [{
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: updateExpression,
        ExpressionAttributeValues: values,
        ExpressionAttributeNames: { '#status': 'status' },
        ConditionExpression: 'version = :currentVersion',
      },
    }], [{
      schoolId: exam.schoolId,
      action: 'EXAM_CLOSED_EARLY',
      target: { type: 'exam', id: exam.examId },
      before: { status: exam.status },
      after: { status: 'closed', endDate: exam.endDate },
      reason,
    }]);
    return (await this.dynamoDBClient.getItem<Exam>(client, context.tenantId, entityKey, true)) as Exam;
  }

  /** EXM-2 — live result cards of the exam with no class-teacher remark or no conduct. */
  private async countCardsMissingRemarks(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, tenantId: string, examId: string): Promise<number> {
    const cards = await queryEveryPage<ResultCard>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<ResultCard>(
        client, 'GSI3', `exam#${examId}`, 'result-card#', 'begins_with',
        'tenantId = :tenantId', { ':tenantId': tenantId }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    return cards.filter((c) => c.isActive !== false && (!c.classTeacherRemark?.trim() || !c.conduct?.trim())).length;
  }

  // ============================================================================
  // DELETE (soft)
  // ============================================================================

  async deleteExam(examId: string, schoolId: string, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.exam(schoolId, examId);

    const existing = await this.dynamoDBClient.getItem<Exam>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) {
      throw new NotFoundException(`Exam ${examId} not found`);
    }

    const scores = await queryEveryPage<ExamScore>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<ExamScore>(
        client, 'GSI1', `tenant#${context.tenantId}#school#${schoolId}`, `exam-score#${examId}#`,
        'begins_with', undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    if (scores.some((row) => row.isActive !== false)) {
      throw new ConflictException({
        errorCode: 'EXAM_HAS_MARKS',
        message: 'This exam already has marks, so it cannot be deleted.',
      });
    }

    const now = new Date().toISOString();
    await this.dynamoDBClient.updateItem<Exam>(
      client,
      context.tenantId,
      entityKey,
      'SET isActive = :isActive, updatedAt = :updatedAt, updatedBy = :updatedBy, version = version + :inc',
      {
        ':isActive': false,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
      },
    );

    this.eventsService.publishExamDeleted(
      context.tenantId,
      examId,
      schoolId,
    ).catch(err => this.logger.error('Failed to publish ExamDeleted event', err));
  }

  /**
   * GB2.5 — the exam types allowed for the tenant's archetype, for the setup
   * checklist to surface eagerly (the create path already rejects out-of-pattern
   * types via `assertExamTypeAllowedForArchetype`). When the archetype can't be
   * resolved, returns the full `ExamPatternKey` enum — permissive, matching the
   * create-path fallback.
   */
  async getExamPattern(
    context: RequestContext,
  ): Promise<{ archetype: string | null; examPattern: ExamPatternKey[] }> {
    let archetype: string | undefined;
    try {
      archetype = await this.tenantMetadataReader.getArchetype(context.tenantId);
    } catch (err: any) {
      // Infra/permission failure (a missing row returns undefined, not a throw).
      this.logger.error(
        `getExamPattern: identity-table read FAILED for ${context.tenantId} ` +
          `(check academics task role GetItem on the identity table); returning full enum. err=${err?.message ?? err}`,
      );
      return { archetype: null, examPattern: [...examPatternKeySchema.options] };
    }
    if (archetype) {
      try {
        return { archetype, examPattern: [...getArchetypeDefaults(archetype).examPattern] };
      } catch {
        // archetype value isn't in the defaults table (e.g. a reserved enum) —
        // a data condition, not infra; fall through to the permissive full enum.
        this.logger.warn(`getExamPattern: no ArchetypeDefaults for ${archetype}; returning full enum`);
      }
    }
    return { archetype: null, examPattern: [...examPatternKeySchema.options] };
  }

  /**
   * Fetch the school via the identity client, translating a 404 into a
   * NotFoundException keyed to the schoolId. Used by createExam +
   * updateExam, both of which need the school's `enabledGradeLevels` for
   * the ELS.1 allowlist check (and createExam additionally for existence).
   */
  private async fetchSchoolOrThrow(schoolId: string, context: RequestContext) {
    const school = await this.identityClient
      .getSchool(schoolId, {
        userId: context.userId,
        jwtToken: context.jwtToken,
        tenantId: context.tenantId,
      })
      .catch((err: any) => {
        if (err?.response?.status === 404 || err?.status === 404) return null;
        throw err;
      });
    if (!school) {
      throw new NotFoundException(`School ${schoolId} not found`);
    }
    return school;
  }

  /**
   * ELS.1 — assert every entry in `gradeLevels` is in the school's Phase-1
   * `enabledGradeLevels`. When the school omits the field (legacy row with
   * neither Phase-1 selection nor a derivable `gradeRange`), skip the check
   * permissively — the identity service backfills from gradeRange on read,
   * so an absent value here means there's nothing to validate against.
   */
  private assertGradeLevelsInSchool(
    examGradeLevels: string[],
    schoolEnabled: string[] | undefined,
    schoolId: string,
  ): void {
    if (!schoolEnabled || schoolEnabled.length === 0) {
      this.logger.warn(
        `assertGradeLevelsInSchool: school ${schoolId} has no enabledGradeLevels; skipping allowlist check`,
      );
      return;
    }
    const allowed = new Set(schoolEnabled);
    const invalid = examGradeLevels.filter((g) => !allowed.has(g));
    if (invalid.length > 0) {
      throw new BadRequestException({
        errorCode: 'EXAM_GRADE_LEVEL_NOT_ENABLED',
        message: `gradeLevels [${invalid.join(', ')}] are not in school.enabledGradeLevels [${schoolEnabled.join(', ')}]`,
        invalidGradeLevels: invalid,
        schoolEnabledGradeLevels: schoolEnabled,
      });
    }
  }

  // ============================================================================
  // INTERNAL — archetype-driven examType narrowing
  // ============================================================================

  /**
   * Asserts examType is allowed for the tenant's archetype. Reads
   * archetypeDefaults[archetype].examPattern at runtime; falls back to
   * permissive (accept any examPatternKey enum value) if tenant metadata
   * cannot be resolved (defensive — same pattern as D.1.3 lazy-seed).
   */
  private async assertExamTypeAllowedForArchetype(
    tenantId: string,
    examType: ExamPatternKey,
  ): Promise<void> {
    let archetype: string | undefined;
    try {
      archetype = await this.tenantMetadataReader.getArchetype(tenantId);
    } catch (err: any) {
      // Infra/permission failure (a missing row returns undefined, not a throw):
      // log loudly, then fail OPEN (accept any type) so a transient identity-table
      // issue doesn't block exam creation.
      this.logger.error(
        `assertExamTypeAllowedForArchetype: identity-table read FAILED for ${tenantId} ` +
          `(check academics task role GetItem on the identity table); accepting any examType. err=${err?.message ?? err}`,
      );
      return;
    }
    if (!archetype) {
      this.logger.warn(`assertExamTypeAllowedForArchetype: tenant ${tenantId} has no archetype; accepting any examType`);
      return;
    }
    let defaults;
    try {
      defaults = getArchetypeDefaults(archetype);
    } catch {
      this.logger.warn(`assertExamTypeAllowedForArchetype: no ArchetypeDefaults for ${archetype}; accepting`);
      return;
    }
    if (!defaults.examPattern.includes(examType)) {
      throw new BadRequestException({
        errorCode: 'EXAM_TYPE_NOT_ALLOWED_FOR_ARCHETYPE',
        message: `examType '${examType}' not in archetype ${archetype} pattern: ${defaults.examPattern.join(', ')}`,
        archetype,
        allowedExamTypes: defaults.examPattern,
      });
    }
  }

  // ============================================================================
  // INTERNAL — CF-04 exam date bounds within grading period
  // ============================================================================

  /** #1743 — moving an exam's dates must not strand a paper's sitting outside them. */
  private async assertSittingsWithinDates(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    examId: string,
    startDate: string,
    endDate: string,
  ): Promise<void> {
    const papers = await queryEveryPage<ExamCourse>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<ExamCourse>(
        client, 'GSI2', `exam#${examId}`, 'course#', 'begins_with',
        'tenantId = :tenantId', { ':tenantId': tenantId }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const outside = papers.filter((p) => p.sittingDate && (p.sittingDate < startDate || p.sittingDate > endDate));
    if (outside.length > 0) {
      throw new ConflictException({
        errorCode: 'EXAM_DATES_EXCLUDE_SITTINGS',
        message: `${outside.length} paper(s) are sat outside ${startDate} to ${endDate}; move or clear their sittings first`,
        examCourseIds: outside.map((p) => p.examCourseId),
      });
    }
  }

  /**
   * CF-04 — assert that an exam's [startDate, endDate] falls within its
   * grading period's [startDate, endDate] in the identity service.
   *
   * Fails open only if the identity service is unreachable so a transient
   * cross-service outage does not block exam authoring; when the term is
   * fetched, out-of-range dates are strictly rejected with 400
   * `EXAM_DATES_OUT_OF_TERM_RANGE`.
   */
  private async assertExamDatesWithinTerm(
    schoolId: string,
    academicYearId: string | undefined,
    termId: string | undefined,
    startDate: string | undefined,
    endDate: string | undefined,
    context: RequestContext,
  ): Promise<void> {
    if (!termId || !academicYearId || !startDate || !endDate) return;
    if (typeof this.identityClient?.getGradingPeriods !== 'function') return;

    let periods: Array<{
      termId: string;
      name: string;
      startDate: string;
      endDate: string;
      isActive?: boolean;
    }>;
    try {
      periods = await this.identityClient.getGradingPeriods(schoolId, academicYearId, context);
    } catch (err: any) {
      this.logger.warn(
        `assertExamDatesWithinTerm: failed to fetch grading periods for school=${schoolId} year=${academicYearId}; skipping term-range check. err=${err?.message ?? err}`,
      );
      return;
    }

    const term = periods.find((p) => p.termId === termId && p.isActive !== false);
    if (!term) {
      throw new BadRequestException({
        errorCode: 'INVALID_GRADING_PERIOD',
        code: 'INVALID_GRADING_PERIOD',
        message: `Grading period "${termId}" was not found or is inactive for academic year ${academicYearId}.`,
        details: { termId, academicYearId, schoolId },
      });
    }
    if (!term.startDate || !term.endDate) return;

    const examStart = startDate.slice(0, 10);
    const examEnd = endDate.slice(0, 10);
    const termStart = term.startDate.slice(0, 10);
    const termEnd = term.endDate.slice(0, 10);

    if (examStart < termStart || examEnd > termEnd) {
      throw new BadRequestException({
        errorCode: 'EXAM_DATES_OUT_OF_TERM_RANGE',
        code: 'EXAM_DATES_OUT_OF_TERM_RANGE',
        message: `Exam dates (${examStart} to ${examEnd}) must fall within grading period "${term.name}" (${termStart} to ${termEnd})`,
        details: {
          termId,
          termName: term.name,
          termStartDate: termStart,
          termEndDate: termEnd,
          examStartDate: examStart,
          examEndDate: examEnd,
        },
      });
    }
  }
}

