/**
 * PromotionCommitService — Sprint D.2.6
 *
 * Atomically commits operator-reviewed promotion decisions. Chunked at
 * 100 items per `TransactWriteItems` (DDB hard limit), counting each
 * decision's writes and audit rows. Per-chunk event; failures surface
 * per-decision so the operator can investigate which rows failed and retry
 * them. A decision on an association that has ended (an exit of a student
 * who has already left, or a promotion of one) is refused up front. The
 * year-end close is the exception: it completes the year rather than ending
 * the student's stay, so the year's outcome is still decided on it.
 *
 * **What each decision writes:**
 *
 * | decision         | AY1 Enrollment (Update)     | AY2 Provisional (Put) |
 * |------------------|-----------------------------|------------------------|
 * | promoted         | promotionDecision='promoted'| YES — provisional row created with priorEnrollmentId |
 * | conditional      | promotionDecision='conditional' | YES — same as promoted (V1 treats them operationally identical per d2-sprint-plan §8 #7) |
 * | retained         | promotionDecision='retained'| no AY2 row (operator may manually re-enroll in AY1 grade later) |
 * | graduated        | the shared exit (ACAD-QA-1): status='graduated', exitWithdrawDate, exitWithdrawTypeDescriptor, endDate, promotionDecision, audit row; on a year-end-closed row, promotionDecision only | no AY2 row |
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
 * enrollmentIds).
 *
 * @see docs/pilot-greenlight/d2-sprint-plan.md §4 D.2.6
 */

import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { flag, recordCoreMetric, versionGuard, type AcademicAuditEvent } from '@app/common-utils';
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
import { getAllowedTransitions } from '../common/utils/enrollment-state-machine';
import { readYearEnrollments } from '../enrollment/enrollment-counts';
import { YEAR_END_EXIT_TYPE, exitAssociation, exitAuditEvent, type AssociationExit } from '../enrollment/exit-association';
import { endStudentSectionAssociations } from '../sections/section-association-end';
import { checkedExitType } from '../enrollment/exit-reasons';
import type {
  PromotionCommitRequestDto,
  PromotionCommitResponseDto,
  PromotionCommitDecisionDto,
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

interface CommitFailure {
  enrollmentId: string;
  reason: string;
}

/** One decision's writes; a chunk commits whole decisions, never part of one. */
interface PlannedDecision {
  decision: PromotionCommitDecisionDto;
  items: TransactItem[];
  events: AcademicAuditEvent[];
}

/** The decisions that end the student's classroom memberships with the exit (a graduation completes the year, as the close does). */
const ENDS_CLASSROOMS: ReadonlySet<PromotionDecision> = new Set(['withdrawn', 'transferred_out']);

/** The year-end close's graduation: the year was completed, so its outcome is still recorded on the association. */
export function closedAtYearEnd(read: Pick<Enrollment, 'status' | 'exitWithdrawTypeDescriptor'>): boolean {
  return read.status === 'graduated' && read.exitWithdrawTypeDescriptor?.trim() === YEAR_END_EXIT_TYPE;
}

/**
 * Why a decision cannot apply to the association as read, or undefined. An
 * association is exited at most once, so every decision needs one that has
 * not ended; on a year-end-closed one, promoted, conditional, retained and
 * graduated record the outcome, and withdrawn and transferred_out are refused.
 */
export function decisionRefusal(read: Pick<Enrollment, 'status' | 'exitWithdrawTypeDescriptor'>, decision: PromotionDecision): string | undefined {
  const exit = EXITS[decision];
  if (closedAtYearEnd(read)) return exit && decision !== 'graduated' ? `the enrollment was closed at year end; it cannot become ${exit.status}` : undefined;
  if (getAllowedTransitions(read.status).length > 0) return undefined;
  return exit ? `the enrollment is ${read.status}; it cannot become ${exit.status}` : `the enrollment is ${read.status}; a ${decision} decision needs an enrollment that has not ended`;
}

@Injectable()
export class PromotionCommitService {
  private readonly logger = new Logger(PromotionCommitService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly audit: AcademicAuditService,
  ) {}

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
    for (const decision of body.decisions) {
      const studentId = studentOf.get(decision.enrollmentId);
      const existing = studentId
        ? await this.dynamoDBClient.getItem<Enrollment>(client, context.tenantId, EntityKeyBuilder.enrollment(schoolId, fromAyId, studentId), true)
        : null;
      if (!existing || existing.enrollmentId !== decision.enrollmentId) {
        failures.push({ enrollmentId: decision.enrollmentId, reason: 'source AY1 enrollment not found' });
        continue;
      }
      const refusal = decisionRefusal(existing, decision.decision);
      if (refusal) {
        failures.push({ enrollmentId: decision.enrollmentId, reason: refusal });
        continue;
      }
      prereadByEnrollmentId.set(decision.enrollmentId, existing);
    }

    const exitTypes = new Map<PromotionDecision, string>();
    for (const [decision, exit] of Object.entries(EXITS) as Array<[PromotionDecision, NonNullable<(typeof EXITS)[PromotionDecision]>]>) {
      exitTypes.set(decision, await checkedExitType('promotion.commit', undefined, exit.exitType, context.tenantId));
    }
    const planned = body.decisions
      .filter((d) => prereadByEnrollmentId.has(d.enrollmentId))
      .map((d) => this.plan(d, prereadByEnrollmentId.get(d.enrollmentId)!, schoolId, fromAyId, targetAyId, exitTypes, context));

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
      chunksSucceeded += 1;
      committedCount += committed.length;
      await this.scheduleAccessExpiries(client, committed, prereadByEnrollmentId, schoolId, context);
      await this.endClassrooms(client, committed, prereadByEnrollmentId, schoolId, fromAyId, context);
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
    const today = new Date().toISOString().slice(0, 10);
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
  ): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);
    const deps = { dynamoDBClient: this.dynamoDBClient, audit: () => this.audit, logger: this.logger };
    for (const d of committed) {
      const studentId = preread.get(d.enrollmentId)?.studentId;
      if (!studentId || !ENDS_CLASSROOMS.has(d.decision)) continue;
      await endStudentSectionAssociations(deps, client, context, schoolId, studentId, fromAyId, today, `Promotion commit: ${d.decision}`);
    }
  }

  /**
   * The writes of one decision. A terminal decision is the association's
   * shared exit transition (ACAD-QA-1) with its audit row; the others, and a
   * graduation on a year-end-closed row, record the decision under the same
   * status and version guard, and promoted or conditional also open the AY2
   * provisional association.
   */
  private plan(
    decision: PromotionCommitDecisionDto,
    ay1: Enrollment,
    schoolId: string,
    fromAyId: string,
    targetAyId: string,
    exitTypes: Map<PromotionDecision, string>,
    context: RequestContext,
  ): PlannedDecision {
    const tableName = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const entityKey = EntityKeyBuilder.enrollment(schoolId, fromAyId, ay1.studentId);

    const exit = closedAtYearEnd(ay1) ? undefined : EXITS[decision.decision];
    if (exit) {
      const exitType = exitTypes.get(decision.decision)!;
      return {
        decision,
        items: [exitAssociation(tableName, context.tenantId, entityKey, ay1, {
          status: exit.status, exitDate: today, exitType, promotionDecision: decision.decision, now, by: context.userId,
        })],
        events: [exitAuditEvent(schoolId, fromAyId, ay1.studentId, exit.action, ay1, {
          status: exit.status, exitWithdrawDate: today, exitWithdrawTypeDescriptor: exitType, promotionDecision: decision.decision,
        }, 'promotion commit')],
      };
    }

    const guard = versionGuard(ay1);
    const items: TransactItem[] = [{
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: 'SET promotionDecision = :decision, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
        // Write-once guard on promotionDecision per D.2.7 AC.
        ConditionExpression: `attribute_not_exists(promotionDecision) AND #status = :observed AND ${guard.condition}`,
        ExpressionAttributeValues: {
          ':decision': decision.decision,
          ':updatedAt': now,
          ':updatedBy': context.userId,
          ':zero': 0,
          ':inc': 1,
          ':observed': ay1.status,
          ...guard.values,
        },
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
      },
    }];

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
          status: 'provisional',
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
    }
    return { decision, items, events: [] };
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
      const owners = [...pending.flatMap((p) => p.items.map(() => p)), ...pending.flatMap((p) => p.events.map(() => p))];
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
        const changed = new Set(reasons.flatMap((r, i) => (r.Code === 'ConditionalCheckFailed' && owners[i] ? [owners[i]] : [])));
        refused.push(...[...changed].map((p) => ({ enrollmentId: p.decision.enrollmentId, reason: CHANGED })));
        pending = pending.filter((p) => !changed.has(p));
      }
    }
    refused.push(...pending.map((p) => ({ enrollmentId: p.decision.enrollmentId, reason: 'chunk transaction canceled; retry' })));
    return { committed: [], refused };
  }
}
