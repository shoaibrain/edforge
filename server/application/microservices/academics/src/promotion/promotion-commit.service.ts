/**
 * PromotionCommitService — Sprint D.2.6
 *
 * Atomically commits operator-reviewed promotion decisions. Chunked at
 * 100 items per `TransactWriteItems` (DDB hard limit), counting each
 * decision's writes and audit rows. Per-chunk event; failures surface
 * per-decision so the operator can investigate which rows failed and retry
 * them. A decision on an association that has ended, including one the
 * year-end close graduated, is refused up front: the order is promote, then
 * close (`promotionRefusal`).
 *
 * **What each decision writes:**
 *
 * | decision         | AY1 Enrollment (Update)     | AY2 Provisional (Put) |
 * |------------------|-----------------------------|------------------------|
 * | promoted         | promotionDecision='promoted'| YES — provisional row created with priorEnrollmentId |
 * | conditional      | promotionDecision='conditional' | YES — same as promoted (V1 treats them operationally identical per d2-sprint-plan §8 #7) |
 * | retained         | promotionDecision='retained'| no AY2 row (operator may manually re-enroll in AY1 grade later) |
 * | graduated        | the shared exit (ACAD-QA-1): status='graduated', exitWithdrawDate, exitWithdrawTypeDescriptor, endDate, promotionDecision, audit row | no AY2 row |
 * | withdrawn        | the shared exit: status='withdrawn', as above, then its classrooms end | no AY2 row |
 * | transferred_out  | the shared exit: status='transferred', as above, then its classrooms end | no AY2 row |
 *
 * **Write-once enforcement (D.2.7 AC):** the Update on AY1 enrollments
 * is guarded by `attribute_not_exists(promotionDecision)` so a second
 * commit on the same enrollment surfaces as a per-decision failure
 * (operator was racing the same student through two parallel sessions).
 *
 * **GSI10 (D.2.7) population:** the new provisional Enrollment's factory
 * (`createEnrollmentEntity`) auto-populates `gsi10pk`/`gsi10sk` when
 * `priorEnrollmentId` is set. No explicit GSI write needed here.
 *
 * **Atomicity:** Per chunk, all ops succeed together or all roll back. A
 * cancelled chunk is sent again without the decisions whose rows changed
 * meanwhile, which are reported as failures. Chunks are independent — chunk
 * N+1 still runs if chunk N failed (the operator retries the failed
 * enrollmentIds). `chunksSucceeded` counts only the chunks whose every
 * decision committed.
 *
 * @see docs/pilot-greenlight/d2-sprint-plan.md §4 D.2.6
 */

import { Injectable, Logger, BadRequestException, Optional } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { flag, localIsoDate, recordCoreMetric, versionGuard, type AcademicAuditEvent } from '@app/common-utils';
import { IdentityClientService } from '../common/services/identity-client.service';
import { accessExpiryItem } from '../students/portal-access-lifecycle';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import {
  EntityKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import {
  Enrollment,
  createEnrollmentEntity,
} from '../common/entities/enrollment.entity';
import { readYearEnrollments } from '../enrollment/enrollment-counts';
import { exitAssociation, exitAuditEvent, statusGuard, type AssociationExit } from '../enrollment/exit-association';
import { promotionRefusal } from './promotion-refusal';
import { cardFailed, finalCards } from './failed-result';
import { endStudentSectionAssociations } from '../sections/section-association-end';
import { checkedExitType } from '../enrollment/exit-reasons';
import type {
  PromotionCommitRequestDto,
  PromotionCommitResponseDto,
  PromotionCommitDecisionDto,
  PromotionCommitOutcomeDto,
  PromotionDecision,
} from '@aibrains/shared-types';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** DynamoDB's TransactWriteItems limit: the decisions' writes plus their audit rows. */
const MAX_TRANSACTION_ITEMS = 100;
const COHORT_CAP = 500;
/** Transactions per chunk: the first, plus a retry after each one that refused some rows. */
const CHUNK_ATTEMPTS = 3;

/** The exits a promotion decision makes: the shared transition, with its descriptor and audit action. */
const EXITS: Partial<Record<PromotionDecision, { status: AssociationExit['status']; exitType: string; action: string }>> = {
  graduated: { status: 'graduated', exitType: 'Graduated', action: 'STUDENT_GRADUATED' },
  withdrawn: { status: 'withdrawn', exitType: 'Other', action: 'STUDENT_WITHDRAWN' },
  transferred_out: { status: 'transferred', exitType: 'Transferred', action: 'STUDENT_TRANSFERRED_OUT' },
};

const CHANGED = 'the enrollment changed meanwhile or already has a decision; reload and retry';
const CLASSROOMS_NOT_ENDED = 'the decision is saved, but not every classroom was ended; run the same decision again';
const NEXT_YEAR_EXISTS = 'the student already has an enrollment in the target year; retrying will not help';

interface CommitFailure {
  enrollmentId: string;
  reason: string;
}

/** The decisions a held promotion can be given. */
const REDECIDABLE: ReadonlySet<PromotionDecision> = new Set(['promoted', 'conditional', 'retained']);
const HELD_CHOICE = 'the final result was failed after this promotion; choose promoted, conditional or retained';

/** The record of a person's decision on a student whose final result is failed. */
function overrideEvent(schoolId: string, ay1: Enrollment, decision: PromotionDecision): AcademicAuditEvent {
  return {
    schoolId,
    action: 'STUDENT_PROMOTION_DECIDED_ON_FAILED_RESULT',
    target: { type: 'Student', id: ay1.studentId },
    before: { promotionDecision: ay1.promotionDecision, held: !!ay1.promotionHold },
    after: { promotionDecision: decision },
  };
}

/** One decision's writes, each with the reason reported when its condition fails; a chunk commits whole decisions, never part of one. */
interface PlannedDecision {
  decision: PromotionCommitDecisionDto;
  items: TransactItem[];
  failureReasons: string[];
  events: AcademicAuditEvent[];
}

/** The decisions that end the student's classroom memberships with the exit (a graduation completes the year, as the close does). */
const ENDS_CLASSROOMS: ReadonlySet<PromotionDecision> = new Set(['withdrawn', 'transferred_out']);

@Injectable()
export class PromotionCommitService {
  private readonly logger = new Logger(PromotionCommitService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly audit: AcademicAuditService,
    @Optional() private readonly identityClient?: IdentityClientService,
  ) {}

  /** #1967 — the school's today in the tenant's timezone; the UTC date is a day behind Nepal until 05:45. */
  private async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone(context)).catch(() => null) ?? null);
  }

  /**
   * Commit operator-reviewed decisions. Returns aggregate counts +
   * per-enrollment failure list for retry.
   */
  async commit(
    schoolId: string,
    fromAyId: string,
    targetAyId: string,
    body: PromotionCommitRequestDto,
    context: RequestContext,
  ): Promise<PromotionCommitResponseDto> {
    this.logger.debug(
      `commit: entry schoolId=${schoolId} fromAyId=${fromAyId} targetAyId=${targetAyId} decisions=${body.decisions.length}`,
    );

    if (fromAyId === targetAyId) {
      throw new BadRequestException(
        'fromAyId and targetAyId must differ for a cross-year promotion commit',
      );
    }
    if (body.decisions.length > COHORT_CAP) {
      // Shared-types schema also caps at 500; second-line defense at service.
      throw new BadRequestException(
        `Decisions count ${body.decisions.length} exceeds cap of ${COHORT_CAP}`,
      );
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const failures: CommitFailure[] = [];

    // GSI1 finds each decision's student; the association itself is read by
    // key, consistently, so its guard holds the state it has now.
    const studentOf = new Map(
      (await readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, fromAyId)).map((e) => [e.enrollmentId, e.studentId]),
    );
    const prereadByEnrollmentId = new Map<string, Enrollment>();
    const alreadyExited: Array<{ decision: PromotionCommitDecisionDto; enrollment: Enrollment }> = [];
    for (const decision of body.decisions) {
      const studentId = studentOf.get(decision.enrollmentId);
      const existing = studentId
        ? await this.dynamoDBClient.getItem<Enrollment>(client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, fromAyId, studentId), true)
        : null;
      if (!existing || existing.enrollmentId !== decision.enrollmentId) {
        failures.push({ enrollmentId: decision.enrollmentId, reason: 'source AY1 enrollment not found' });
        continue;
      }
      const refusal = promotionRefusal(existing);
      if (refusal) {
        failures.push({ enrollmentId: decision.enrollmentId, reason: refusal });
        if (ENDS_CLASSROOMS.has(decision.decision) && existing.promotionDecision === decision.decision) {
          alreadyExited.push({ decision, enrollment: existing });
        }
        continue;
      }
      if (existing.promotionHold && !REDECIDABLE.has(decision.decision)) {
        failures.push({ enrollmentId: decision.enrollmentId, reason: HELD_CHOICE });
        continue;
      }
      prereadByEnrollmentId.set(decision.enrollmentId, existing);
    }

    const { overFailed, resultOut } = await this.finalResults(client, context.tenantId, body.decisions, prereadByEnrollmentId);

    const exitTypes = new Map<PromotionDecision, string>();
    for (const [decision, exit] of Object.entries(EXITS) as Array<[PromotionDecision, NonNullable<(typeof EXITS)[PromotionDecision]>]>) {
      exitTypes.set(decision, await checkedExitType('promotion.commit', undefined, exit.exitType, context.tenantId));
    }
    const planned = body.decisions
      .filter((d) => prereadByEnrollmentId.has(d.enrollmentId))
      .map((d) => {
        const ay1 = prereadByEnrollmentId.get(d.enrollmentId)!;
        return ay1.promotionHold
          ? this.planHeld(d, ay1, schoolId, fromAyId, targetAyId, context)
          : this.plan(d, ay1, schoolId, fromAyId, targetAyId, exitTypes, context, overFailed.has(d.enrollmentId), resultOut.has(d.enrollmentId));
      });

    if (body.dryRun) return this.dryRun(schoolId, fromAyId, targetAyId, planned, prereadByEnrollmentId, failures);

    // An earlier run saved these exits but may have stopped before ending the classrooms.
    for (const { decision, enrollment } of alreadyExited) {
      const unfinished = await this.endClassrooms(
        client, [decision], new Map([[decision.enrollmentId, enrollment]]), schoolId, fromAyId, context, enrollment.exitWithdrawDate,
      );
      failures.push(...unfinished);
    }

    const chunks: PlannedDecision[][] = [];
    for (const p of planned) {
      const last = chunks[chunks.length - 1];
      const size = (c: PlannedDecision[]) => c.reduce((n, q) => n + q.items.length + q.events.length, 0);
      if (last && size(last) + p.items.length + p.events.length <= MAX_TRANSACTION_ITEMS) last.push(p);
      else chunks.push([p]);
    }

    let committedCount = 0;
    let chunksSucceeded = 0;
    for (const [chunkIndex, chunk] of chunks.entries()) {
      const { committed, refused } = await this.writeChunk(client, chunk, context);
      failures.push(...refused);
      if (committed.length === 0) continue;
      if (refused.length === 0) chunksSucceeded += 1;
      committedCount += committed.length;
      await this.scheduleAccessExpiries(client, committed, prereadByEnrollmentId, schoolId, context);
      failures.push(...await this.endClassrooms(client, committed, prereadByEnrollmentId, schoolId, fromAyId, context));
      this.eventsService.publishEnrollmentPromoted(
        context.tenantId, schoolId, fromAyId, targetAyId,
        chunkIndex, committed.length, committed.length,
      ).catch((err) =>
        this.logger.error('Failed to publish EnrollmentPromoted event', err as Error),
      );
    }

    return {
      fromAyId,
      targetAyId,
      schoolId,
      committedCount,
      chunksTotal: chunks.length,
      chunksSucceeded,
      failures: failures.length > 0 ? failures : undefined,
    };
  }

  /**
   * W1C-2.5 (#1554) — a dry run checks and plans every decision as the commit
   * does and writes nothing. A decision the write-once guard would refuse (the
   * association already has one) is listed as a failure; the rest are the
   * outcomes the commit would make.
   */
  private dryRun(
    schoolId: string,
    fromAyId: string,
    targetAyId: string,
    planned: PlannedDecision[],
    preread: Map<string, Enrollment>,
    failures: CommitFailure[],
  ): PromotionCommitResponseDto {
    const outcomes: PromotionCommitOutcomeDto[] = [];
    for (const { decision } of planned) {
      const ay1 = preread.get(decision.enrollmentId)!;
      const exit = EXITS[decision.decision];
      if (!exit && ay1.promotionDecision && !ay1.promotionHold) {
        failures.push({ enrollmentId: decision.enrollmentId, reason: CHANGED });
        continue;
      }
      const opensNextYear = (decision.decision === 'promoted' || decision.decision === 'conditional') && decision.targetGradeLevel;
      outcomes.push({
        enrollmentId: decision.enrollmentId,
        studentId: ay1.studentId,
        ...(ay1.studentName && { studentName: ay1.studentName }),
        ...(ay1.gradeLevel && { gradeLevel: ay1.gradeLevel }),
        decision: decision.decision,
        status: exit?.status ?? ay1.status,
        ...(opensNextYear && { nextYearGradeLevel: decision.targetGradeLevel }),
      });
    }
    return {
      fromAyId,
      targetAyId,
      schoolId,
      committedCount: 0,
      chunksTotal: 0,
      chunksSucceeded: 0,
      failures: failures.length > 0 ? failures : undefined,
      dryRun: true,
      outcomes,
    };
  }

  /**
   * CORE-11.B01 (POL-05) — with `guardianAccessLifecycle` on, a committed
   * graduation or withdrawal ends portal access once the POL-05 window
   * closes (an expiry item that re-checks the student then). Best effort
   * after the commit: a failure is logged and counted.
   */
  private async scheduleAccessExpiries(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    chunk: PromotionCommitDecisionDto[],
    preread: Map<string, Enrollment>,
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    const ending = chunk.filter((d) => d.decision === 'graduated' || d.decision === 'withdrawn');
    if (ending.length === 0 || (await flag('academics', 'guardianAccessLifecycle')) !== 'on') return;
    const today = await this.schoolToday(context);
    for (const d of ending) {
      const studentId = preread.get(d.enrollmentId)?.studentId;
      if (!studentId) continue;
      const reason = d.decision as 'graduated' | 'withdrawn';
      try {
        await this.dynamoDBClient.putItem(client, accessExpiryItem(context.tenantId, { studentId, schoolId, reason }, today), 'attribute_not_exists(entityKey)');
      } catch (err: unknown) {
        this.logger.error({ action: 'access_expiry.schedule_failed', reason, error: err instanceof Error ? err.message : String(err) });
        recordCoreMetric('AccessExpiryScheduleFailed', { Service: 'academics', reason });
      }
    }
  }

  /** A committed withdrawal or transfer out ends the student's classrooms at the school for the year, as the other exits do. */
  private async endClassrooms(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    committed: PromotionCommitDecisionDto[],
    preread: Map<string, Enrollment>,
    schoolId: string,
    fromAyId: string,
    context: RequestContext,
    exitDate?: string,
  ): Promise<CommitFailure[]> {
    const lastDay = exitDate ?? await this.schoolToday(context);
    const unfinished: CommitFailure[] = [];
    const deps = { dynamoDBClient: this.dynamoDBClient, audit: () => this.audit, logger: this.logger };
    for (const d of committed) {
      const studentId = preread.get(d.enrollmentId)?.studentId;
      if (!studentId || !ENDS_CLASSROOMS.has(d.decision)) continue;
      const { failed } = await endStudentSectionAssociations(deps, client, context, schoolId, studentId, fromAyId, lastDay, `Promotion commit: ${d.decision}`);
      if (failed > 0) unfinished.push({ enrollmentId: d.enrollmentId, reason: CLASSROOMS_NOT_ENDED });
    }
    return unfinished;
  }

  /**
   * The writes of one decision. A terminal decision is the association's
   * shared exit transition (ACAD-QA-1) with its audit row; the others record
   * the decision under the same status and version guard, and promoted or
   * conditional also open the AY2 provisional association.
   */
  private plan(
    decision: PromotionCommitDecisionDto,
    ay1: Enrollment,
    schoolId: string,
    fromAyId: string,
    targetAyId: string,
    exitTypes: Map<PromotionDecision, string>,
    context: RequestContext,
    overFailed: boolean,
    resultOut: boolean,
  ): PlannedDecision {
    const tableName = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const entityKey = EntityKeyBuilder.enrollment(schoolId, fromAyId, ay1.studentId);

    const exit = EXITS[decision.decision];
    if (exit) {
      const exitType = exitTypes.get(decision.decision)!;
      return {
        decision,
        items: [exitAssociation(tableName, context.tenantId, entityKey, ay1, {
          status: exit.status, exitDate: today, exitType, promotionDecision: decision.decision, now, by: context.userId,
        })],
        failureReasons: [CHANGED],
        events: [exitAuditEvent(schoolId, fromAyId, ay1.studentId, exit.action, ay1, {
          status: exit.status, exitWithdrawDate: today, exitWithdrawTypeDescriptor: exitType, promotionDecision: decision.decision,
        }, 'promotion commit')],
      };
    }

    const guard = versionGuard(ay1);
    const lifecycle = statusGuard(ay1);
    const items: TransactItem[] = [{
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: `SET promotionDecision = :decision, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc${overFailed ? ', promotionOverride = :override' : ''}`,
        // Write-once guard on promotionDecision per D.2.7 AC.
        ConditionExpression: `attribute_not_exists(promotionDecision) AND ${lifecycle.condition} AND ${guard.condition}`,
        ExpressionAttributeValues: {
          ':decision': decision.decision,
          ':updatedAt': now,
          ':updatedBy': context.userId,
          ':zero': 0,
          ':inc': 1,
          ...(overFailed && { ':override': { reason: 'final_result_failed', by: context.userId, at: now } }),
          ...lifecycle.values,
          ...guard.values,
        },
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
      },
    }];
    const failureReasons = [CHANGED];

    if ((decision.decision === 'promoted' || decision.decision === 'conditional') && decision.targetGradeLevel) {
      const provisional = createEnrollmentEntity(
        context.tenantId,
        uuid(),
        ay1.studentId,
        schoolId,
        targetAyId,
        {
          studentName: ay1.studentName,
          gradeLevel: decision.targetGradeLevel,
          // A published final result activates next year; one already out will not be published again.
          status: resultOut ? 'enrolled' : 'provisional',
          entryDate: today,
          enrollmentDate: today,
          startDate: today,
          enrollmentType: 'returning',
          priorEnrollmentId: ay1.enrollmentId,
          sectionId: undefined, // operator assigns section post-flip
          createdAt: now,
          createdBy: context.userId,
          updatedAt: now,
          updatedBy: context.userId,
          version: 1,
        },
      );
      items.push({
        Put: {
          TableName: tableName,
          Item: provisional as unknown as Record<string, unknown>,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
      failureReasons.push(NEXT_YEAR_EXISTS);
    }
    const events = overFailed ? [overrideEvent(schoolId, ay1, decision.decision)] : [];
    return { decision, items, failureReasons, events };
  }

  /**
   * Of the promote and conditional decisions, whose student has a failed final
   * result, and whose final result is already published.
   */
  private async finalResults(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    decisions: PromotionCommitDecisionDto[],
    preread: Map<string, Enrollment>,
  ): Promise<{ overFailed: Set<string>; resultOut: Set<string> }> {
    const promoting = decisions.filter((d) => preread.has(d.enrollmentId) && (d.decision === 'promoted' || d.decision === 'conditional'));
    const overFailed = new Set<string>();
    const resultOut = new Set<string>();
    for (let i = 0; i < promoting.length; i += 10) {
      await Promise.all(promoting.slice(i, i + 10).map(async ({ enrollmentId }) => {
        const cards = await finalCards(this.dynamoDBClient, client, tenantId, enrollmentId);
        if (cards.some(cardFailed)) overFailed.add(enrollmentId);
        if (cards.some((c) => c.status === 'published')) resultOut.add(enrollmentId);
      }));
    }
    return { overFailed, resultOut };
  }

  /**
   * A new decision on a held promotion. The next year's provisional enrollment
   * already exists, so it is activated: in the target grade when promoted, in
   * the same grade again when retained.
   */
  private planHeld(
    decision: PromotionCommitDecisionDto,
    ay1: Enrollment,
    schoolId: string,
    fromAyId: string,
    targetAyId: string,
    context: RequestContext,
  ): PlannedDecision {
    const tableName = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const retained = decision.decision === 'retained';
    const grade = retained ? ay1.gradeLevel : decision.targetGradeLevel;
    const guard = versionGuard(ay1);
    const lifecycle = statusGuard(ay1);
    const items: TransactItem[] = [{
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.enrollment(schoolId, fromAyId, ay1.studentId) },
        UpdateExpression: `SET promotionDecision = :decision, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc${retained ? '' : ', promotionOverride = :override'} REMOVE promotionHold`,
        ConditionExpression: `attribute_exists(promotionHold) AND ${lifecycle.condition} AND ${guard.condition}`,
        ExpressionAttributeValues: {
          ':decision': decision.decision,
          ':updatedAt': now,
          ':updatedBy': context.userId,
          ':zero': 0,
          ':inc': 1,
          ...(!retained && { ':override': { reason: 'final_result_failed', by: context.userId, at: now } }),
          ...lifecycle.values,
          ...guard.values,
        },
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
      },
    }, {
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.enrollment(schoolId, targetAyId, ay1.studentId) },
        UpdateExpression: `SET #status = :enrolled, gradeLevel = :grade, gsi1sk = :gsi1sk, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc${retained ? ', repeatGradeIndicator = :repeat' : ''}`,
        ConditionExpression: '#status = :provisional AND priorEnrollmentId = :prior',
        ExpressionAttributeValues: {
          ':enrolled': 'enrolled',
          ':provisional': 'provisional',
          ':prior': ay1.enrollmentId,
          ':grade': grade,
          ':gsi1sk': `ENROLLMENT#${targetAyId}#${grade}`,
          ':updatedAt': now,
          ':updatedBy': context.userId,
          ':zero': 0,
          ':inc': 1,
          ...(retained && { ':repeat': true }),
        },
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
      },
    }];
    const events = [overrideEvent(schoolId, ay1, decision.decision)];
    return { decision, items, failureReasons: [CHANGED, 'the next year enrollment is no longer waiting; check it for the target year'], events };
  }

  /**
   * Commits a chunk's decisions together. When the transaction is cancelled,
   * the decisions whose own writes failed their condition are refused and the
   * rest are sent again, so one row that changed meanwhile does not hold back
   * the others.
   */
  private async writeChunk(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    chunk: PlannedDecision[],
    context: RequestContext,
  ): Promise<{ committed: PromotionCommitDecisionDto[]; refused: CommitFailure[] }> {
    const refused: CommitFailure[] = [];
    let pending = chunk;
    for (let attempt = 0; attempt < CHUNK_ATTEMPTS && pending.length > 0; attempt++) {
      const items = pending.flatMap((p) => p.items);
      const owners = [
        ...pending.flatMap((p) => p.failureReasons.map((reason) => ({ p, reason }))),
        ...pending.flatMap((p) => p.events.map(() => ({ p, reason: CHANGED }))),
      ];
      try {
        await this.audit.commit(client, context, items, pending.flatMap((p) => p.events));
        return { committed: pending.map((p) => p.decision), refused };
      } catch (err: unknown) {
        const reasons = (err as { name?: string })?.name === 'TransactionCanceledException'
          ? (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons
          : undefined;
        if (!reasons) {
          this.logger.warn(`writeChunk: chunk failed — ${err instanceof Error ? err.message : String(err)}`);
          return { committed: [], refused: [...refused, ...pending.map((p) => ({ enrollmentId: p.decision.enrollmentId, reason: 'chunk transaction failed; retry' }))] };
        }
        const changed = new Map<PlannedDecision, string>();
        reasons.forEach((r, i) => {
          const owner = owners[i];
          if (r.Code === 'ConditionalCheckFailed' && owner && !changed.has(owner.p)) changed.set(owner.p, owner.reason);
        });
        refused.push(...[...changed].map(([p, reason]) => ({ enrollmentId: p.decision.enrollmentId, reason })));
        pending = pending.filter((p) => !changed.has(p));
      }
    }
    refused.push(...pending.map((p) => ({ enrollmentId: p.decision.enrollmentId, reason: 'chunk transaction canceled; retry' })));
    return { committed: [], refused };
  }
}
