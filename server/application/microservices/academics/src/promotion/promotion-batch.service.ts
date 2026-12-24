/**
 * PromotionBatchService — Sprint D.2.5
 *
 * Backing service for the operator-review-before-commit batch evaluation
 * endpoint: `POST /academics/schools/:id/academic-years/:fromAyId/promote-from`.
 *
 * **Read-only by design.** This service NEVER writes to DDB. It gathers
 * inputs (Enrollments + PromotionRule + ResultCards + Attendance%) and
 * hands them to the pure-function evaluator (D.2.4). The operator
 * reviews suggestions, optionally edits, then POSTs to D.2.6 commit.
 *
 * **Inputs gathered per enrollment in scope:**
 *   1. Enrollment row (via GSI1 query on the cohort)
 *   2. PromotionRule for (schoolId, gradeLevel) — lazy-seeded if absent
 *      via existing PromotionRulesService.listPromotionRules path
 *   3. Terminal ResultCards keyed by enrollmentId via GSI2 with
 *      `isTerminalExam = true` filter
 *   4. Attendance% from AttendanceService.getStudentAttendanceSummary,
 *      scoped to the source AY's date range (looked up via
 *      IdentityClientService.getAcademicYears)
 *
 * **Cohort cap (defensive):** ≤500 enrollments per request. PABSON
 * sections are ~30-40 students; even all grades in a school stay well
 * under 500. Operators with bigger cohorts split by gradeLevel.
 *
 * **No side effects on archetype:** the evaluator + PromotionRule path
 * stay archetype-blind. Validated by `evaluatePromotion`'s static
 * guardrails in `promotion-evaluator.service.ts`.
 *
 * @see docs/pilot-greenlight/d2-sprint-plan.md §4 D.2.5
 */

import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getGradeIndex, subjectPassed } from '@aibrains/shared-types';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import {
  GSIKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import { Enrollment } from '../common/entities/enrollment.entity';
import { ResultCard } from '../common/entities/result-card.entity';
import { PromotionRulesService } from '../promotion-rules/promotion-rules.service';
import {
  PromotionEvaluatorService,
  type EvaluatorResultCard,
  type EvaluatorRule,
  type PromotionEvaluationOutput,
} from './promotion-evaluator.service';
import { AttendanceService } from '../attendance/attendance.service';
import { promotionRefusal } from './promotion-refusal';
import type {
  PromotionEvaluationRequestDto,
  PromotionEvaluationResponseDto,
  PromotionRuleResponseDto,
} from '@aibrains/shared-types';

const COHORT_CAP = 500;

@Injectable()
export class PromotionBatchService {
  private readonly logger = new Logger(PromotionBatchService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly promotionRulesService: PromotionRulesService,
    private readonly promotionEvaluator: PromotionEvaluatorService,
    private readonly attendanceService: AttendanceService,
  ) {}

  /**
   * Evaluate every enrollment in (schoolId, fromAyId, gradeLevel) — or
   * the subset specified by `enrollmentIds` — and return per-enrollment
   * suggestion-with-reasoning. Read-only.
   */
  async evaluate(
    schoolId: string,
    fromAyId: string,
    targetAyId: string,
    gradeLevel: string,
    body: PromotionEvaluationRequestDto,
    context: RequestContext,
  ): Promise<PromotionEvaluationResponseDto> {
    this.logger.debug(
      `evaluate: entry schoolId=${schoolId} fromAyId=${fromAyId} targetAyId=${targetAyId} gradeLevel=${gradeLevel} enrollmentIdsCount=${body.enrollmentIds?.length ?? 'all'}`,
    );

    if (fromAyId === targetAyId) {
      throw new BadRequestException(
        'fromAyId and targetAyId must differ for a cross-year promotion evaluation',
      );
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // 1. Resolve PromotionRule once (lazy-seed if absent — same path as
    //    operator listing the rule for the same gradeLevel).
    const rules = await this.promotionRulesService.listPromotionRules(
      { schoolId, gradeLevel },
      context,
    );
    if (rules.length === 0) {
      // Should never happen: listPromotionRules with gradeLevel + empty
      // result triggers the D.2.3 lazy-seed. Defensive 404.
      throw new NotFoundException(
        `No active PromotionRule found for schoolId=${schoolId} gradeLevel=${gradeLevel}`,
      );
    }
    const rule = rules[0]!;
    const evaluatorRule: EvaluatorRule = {
      ruleId: rule.ruleId,
      passingThresholdPct: rule.passingThresholdPct,
      minAttendancePct: rule.minAttendancePct,
      subjectsRequired: rule.subjectsRequired ?? [],
    };

    // 2. Look up the source AY date-range for attendance scoping.
    //    IdentityClientService.getAcademicYears returns all years for the
    //    school; we filter by yearId rather than make a per-call request.
    const allYears = await this.identityClient.getAcademicYears(schoolId, context).catch(() => []);
    const fromAy = allYears.find((y) => y.yearId === fromAyId);
    if (!fromAy) {
      throw new NotFoundException(
        `AcademicYear ${fromAyId} not found in school ${schoolId}`,
      );
    }

    // W1C-2.5 (#1554) — the school's top grade is the highest of its enabled
    // grades in catalog order; its eligible students graduate.
    const isFinalGrade = await this.isTopGrade(schoolId, gradeLevel, context);

    // 3. List enrollments in cohort scope.
    const { cohort, missingEnrollmentIds } = await this.fetchCohort(
      client,
      context.tenantId,
      schoolId,
      fromAyId,
      gradeLevel,
      body.enrollmentIds,
    );

    if (cohort.length > COHORT_CAP) {
      throw new BadRequestException(
        `Cohort size ${cohort.length} exceeds defensive cap of ${COHORT_CAP}. Split by gradeLevel or enrollmentIds[] in the request body.`,
      );
    }

    // An ended association takes no decision (the commit refuses it), so it is
    // listed with the reason instead of being offered one.
    const endedEnrollments: NonNullable<PromotionEvaluationResponseDto['endedEnrollments']> = [];
    const open: Enrollment[] = [];
    for (const enrollment of cohort) {
      const reason = promotionRefusal(enrollment);
      if (reason) {
        endedEnrollments.push({
          enrollmentId: enrollment.enrollmentId,
          studentId: enrollment.studentId,
          ...(enrollment.studentName && { studentName: enrollment.studentName }),
          status: enrollment.status,
          reason,
        });
      } else open.push(enrollment);
    }

    // 4. Per-enrollment: gather ResultCards + attendance% + evaluate.
    const results: PromotionEvaluationResponseDto['results'] = [];
    for (const enrollment of open) {
      const resultCards = await this.fetchTerminalResultCards(
        client,
        context.tenantId,
        enrollment.enrollmentId,
      );

      const evaluatorCards: EvaluatorResultCard[] = resultCards.map((card) => ({
        cardId: card.cardId,
        enrollmentId: card.enrollmentId,
        examId: card.examId,
        isTerminalExam: card.isTerminalExam,
        totalScore: card.totalScore,
        totalMaxMarks: card.totalMaxMarks,
        courseScores: card.courseScores.map((cs) => ({
          courseId: cs.courseId,
          academicSubject: cs.academicSubject,
          isPassing: subjectPassed(cs, card.result ? 'division' : 'letter'),
        })),
      }));

      const attendanceSummary = await this.attendanceService
        .getStudentAttendanceSummary(
          enrollment.studentId,
          schoolId,
          fromAyId,
          fromAy.startDate,
          fromAy.endDate,
          context,
          enrollment.studentName ?? '',
        )
        .catch((err) => {
          // Not measured is not 0%: the evaluator marks the row for review
          // (attendance_unavailable) instead of asserting an attendance failure.
          this.logger.warn(
            `evaluate: attendance lookup failed for enrollmentId=${enrollment.enrollmentId}; attendance unavailable. err=${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        });

      const attendancePct = attendanceSummary?.attendanceRate ?? null;

      const output = this.promotionEvaluator.evaluate({
        enrollmentId: enrollment.enrollmentId,
        studentId: enrollment.studentId,
        studentName: enrollment.studentName,
        resultCards: evaluatorCards,
        attendancePct,
        rule: evaluatorRule,
        isFinalGrade,
      });

      results.push({ ...output, ...(enrollment.promotionHold && { held: enrollment.promotionHold }) });
    }

    // 5. Audit event with the suggestion-mix.
    const suggestionsByDecision: Record<string, number> = {};
    for (const r of results) {
      suggestionsByDecision[r.suggestedDecision] =
        (suggestionsByDecision[r.suggestedDecision] ?? 0) + 1;
    }
    this.eventsService.publishPromotionBatchEvaluated(
      context.tenantId, schoolId, fromAyId, targetAyId, gradeLevel,
      results.length, suggestionsByDecision,
    ).catch((err) =>
      this.logger.error('Failed to publish PromotionBatchEvaluated event', err as Error),
    );

    return {
      fromAyId,
      targetAyId,
      gradeLevel,
      schoolId,
      evaluatedCount: results.length,
      results,
      isFinalGrade,
      ...(missingEnrollmentIds.length > 0 && { missingEnrollmentIds }),
      ...(endedEnrollments.length > 0 && { endedEnrollments }),
    };
  }

  /** Without the school's enabled grades the top grade is unknown, and nobody is suggested to graduate. */
  private async isTopGrade(schoolId: string, gradeLevel: string, context: RequestContext): Promise<boolean> {
    try {
      const school = await this.identityClient.getSchool(schoolId, context);
      // The stored list is not kept in catalog order, so rank each code.
      const top = (school.enabledGradeLevels ?? []).reduce<string | undefined>(
        (best, code) => (best === undefined || getGradeIndex(code) > getGradeIndex(best) ? code : best), undefined);
      return top !== undefined && getGradeIndex(top) >= 0 && top.trim().toUpperCase() === gradeLevel.trim().toUpperCase();
    } catch (err) {
      this.logger.warn(`evaluate: school grades unavailable for schoolId=${schoolId}; no graduation suggested. err=${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * The (schoolId, fromAyId, gradeLevel) cohort from every page of the year's
   * enrollment rows, matched on the exact grade (a `…#1` key prefix would also
   * take grades 10–12). Requested `enrollmentIds` are resolved across all pages
   * and those outside the cohort come back as `missingEnrollmentIds`.
   */
  private async fetchCohort(
    client: DynamoDBDocumentClient,
    tenantId: string,
    schoolId: string,
    fromAyId: string,
    gradeLevel: string,
    enrollmentIds: string[] | undefined,
  ): Promise<{ cohort: Enrollment[]; missingEnrollmentIds: string[] }> {
    const yearRows = await this.gsiEveryPage<Enrollment>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `ENROLLMENT#${fromAyId}#`,
    );
    const grade = yearRows.filter((e) => e.gradeLevel === gradeLevel);
    if (!enrollmentIds || enrollmentIds.length === 0) return { cohort: grade, missingEnrollmentIds: [] };
    const idSet = new Set(enrollmentIds);
    const cohort = grade.filter((e) => idSet.has(e.enrollmentId));
    const found = new Set(cohort.map((e) => e.enrollmentId));
    return { cohort, missingEnrollmentIds: [...idSet].filter((id) => !found.has(id)) };
  }

  /**
   * GSI2 enrollment-centric query for ResultCards, filtered to terminal
   * exams (isTerminalExam = true). The filter runs on the DDB side via
   * FilterExpression — efficient for typical V1 sizes (1-2 terminal
   * exams per enrollment per AY).
   */
  private async fetchTerminalResultCards(
    client: DynamoDBDocumentClient,
    tenantId: string,
    enrollmentId: string,
  ): Promise<ResultCard[]> {
    // ResultCard GSI2: gsi2pk = enrollment#{enrollmentId}, gsi2sk = result-card#…
    const cards = await this.gsiEveryPage<ResultCard>(
      client, 'GSI2', `enrollment#${enrollmentId}`, 'result-card#',
      'isTerminalExam = :isTerminal', { ':isTerminal': true },
    );
    return cards.filter((card) => card.isActive !== false);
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
