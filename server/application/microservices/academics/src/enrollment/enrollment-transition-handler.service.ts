/**
 * EnrollmentTransitionHandlerService — Sprint D.2.9
 *
 * Subscribes (synchronously, via DI) to ResultCardsService.publish for
 * the cross-year handoff. When a terminal ResultCard is published, this
 * handler:
 *   1. Looks up the provisional AY2 enrollments that point to the
 *      AY1 enrollment via GSI10 (priorEnrollmentId-centric, sparse).
 *   2. Hands them to EnrollmentFlipService for atomic provisional→enrolled.
 *
 * **Why synchronous DI instead of @OnEvent / EventEmitter:**
 * `@nestjs/event-emitter` is not a dependency of this monorepo. The
 * sprint plan's recommended Option (a) "in-process @OnEvent" mapped
 * exactly to a synchronous service-method call in NestJS DI terms.
 * Same semantics, no new dependency, the call is invoked from
 * ResultCardsService.publish() after the publish + audit succeed.
 *
 * **Idempotency:** the flip itself is idempotent via the
 * `status = 'provisional'` condition expression on the Update. Re-firing
 * this handler on the same cardId is safe — already-flipped rows return
 * `skipped`, not `failed`.
 *
 * **Non-terminal events are early-returns:** only terminal exams trigger
 * cross-year promotion. Mid-year publishes (Term-1, Term-2, send-up,
 * pre-board) call this handler but bail before any DDB work.
 *
 * @see docs/pilot-greenlight/d2-sprint-plan.md §4 D.2.9
 */

import { Injectable, Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { cardFailed, finalCards } from '../promotion/failed-result';
import { Enrollment, enrollmentPriorGsi10pk } from '../common/entities/enrollment.entity';
import { EnrollmentFlipService, FlipResult } from './enrollment-flip.service';

export interface ResultPublishedNotification {
  tenantId: string;
  cardId: string;
  /** AY1 (prior-AY) enrollmentId — provenance for the flip lookup. */
  enrollmentId: string;
  schoolId: string;
  termId: string;
  examId: string;
  isTerminal: boolean;
}

@Injectable()
export class EnrollmentTransitionHandlerService {
  private readonly logger = new Logger(EnrollmentTransitionHandlerService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly flipService: EnrollmentFlipService,
  ) {}

  /**
   * Handle a `result.published` notification. Called synchronously from
   * `ResultCardsService.publish` (post-publish, post-event-emit). Errors
   * are caught + logged — they must NEVER bubble up to fail the publish.
   *
   * Returns the FlipResult on terminal events, or `null` on
   * non-terminal events or no provisional rows.
   */
  async handleResultPublished(
    notification: ResultPublishedNotification,
  ): Promise<FlipResult | null> {
    const { tenantId, cardId, enrollmentId, isTerminal } = notification;

    if (!isTerminal) {
      this.logger.debug(
        `handleResultPublished: non-terminal exam (cardId=${cardId}); no flip`,
      );
      return null;
    }

    try {
      const provisionals = await this.findProvisionalsByPrior(tenantId, enrollmentId);
      if (provisionals.length === 0) {
        this.logger.debug(
          `handleResultPublished: no provisional AY2 rows for priorEnrollmentId=${enrollmentId}; cardId=${cardId}; no-op`,
        );
        return null;
      }

      if (await this.holdIfFailed(notification)) return null;

      this.logger.log(
        `handleResultPublished: flipping ${provisionals.length} provisional row(s) for priorEnrollmentId=${enrollmentId}; cardId=${cardId}`,
      );

      return await this.flipService.promoteProvisionalToEnrolled(provisionals, {
        tenantId,
        userId: 'system:enrollment-transition-handler',
        triggeringCardId: cardId,
      });
    } catch (err: unknown) {
      // Catch-all: this handler MUST NOT throw, so a downstream DDB
      // outage doesn't poison the upstream ResultCardsService.publish.
      // Operator can manually re-trigger the flip via a follow-up
      // smoke + script if a transient failure swallows the flip.
      this.logger.error(
        `handleResultPublished: flip failed for cardId=${cardId} priorEnrollmentId=${enrollmentId}: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
      return null;
    }
  }

  /**
   * A promotion confirmed before the result was out is checked against it now.
   * A failed result holds next year's enrollment and records why on the source
   * enrollment, unless a person already chose to promote over it (or chose
   * `conditional`). A read that fails throws, so nothing is activated unchecked.
   */
  private async holdIfFailed({ tenantId, schoolId, enrollmentId }: ResultPublishedNotification): Promise<boolean> {
    const client = this.dynamoDBClient.getSystemClient();
    const cards = await finalCards(this.dynamoDBClient, client, tenantId, enrollmentId);
    const failed = cards.find((c) => c.status === 'published' && cardFailed(c));
    if (!failed) return false;
    const key = EntityKeyBuilder.enrollment(schoolId, failed.academicYearId, failed.studentId);
    const source = await this.dynamoDBClient.getItem<Enrollment>(client, tenantId, key, true);
    if (source?.promotionDecision !== 'promoted' || source.promotionOverride) return false;
    if (!source.promotionHold) {
      const heldAt = new Date().toISOString();
      await this.dynamoDBClient.updateItem(
        client, tenantId, key,
        'SET promotionHold = :hold, updatedAt = :now, #version = if_not_exists(#version, :zero) + :inc',
        { ':hold': { reason: 'final_result_failed', cardId: failed.cardId, heldAt }, ':now': heldAt, ':zero': 0, ':inc': 1 },
        undefined,
        { '#version': 'version' },
      );
      this.logger.warn(`handleResultPublished: promotion held, final result failed, cardId=${failed.cardId}`);
    }
    return true;
  }

  /**
   * GSI10 query for provisional AY2 enrollments whose `priorEnrollmentId`
   * matches the just-published AY1 enrollment. Sparse index → only
   * provisional/post-commit rows surface here.
   */
  private async findProvisionalsByPrior(
    tenantId: string,
    priorEnrollmentId: string,
  ): Promise<Enrollment[]> {
    const client = this.dynamoDBClient.getSystemClient();
    const result = await this.dynamoDBClient.queryGSI<Enrollment>(
      client,
      'GSI10',
      enrollmentPriorGsi10pk(priorEnrollmentId),
      'ENROLLMENT#',
      'begins_with',
      // Belt-and-suspenders: GSI10 is already sparse (only rows with
      // priorEnrollmentId carry the keys), but filter on status too so
      // a future non-provisional use of GSI10 doesn't double-flip.
      // This is the system client and the GSI10 key has no tenant segment, so
      // the tenant filter is the only thing that keeps the read to one tenant.
      '#status = :provisional AND tenantId = :tenantId',
      { ':provisional': 'provisional', ':tenantId': tenantId },
      { '#status': 'status' },
      100,
    );
    return result.items;
  }
}
