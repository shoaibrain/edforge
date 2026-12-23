import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { academicFlagOn, shortHolderName } from '@app/common-utils';
import type { CheckablePaperType } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { DocVerifyIndexService } from './doc-verify-index.service';

type DdbClient = Awaited<ReturnType<DynamoDBClientService['getClient']>>;
type CardKind = Extract<CheckablePaperType, 'student_id_card' | 'admit_card'>;

export interface CardHolder {
  studentId: string;
  firstName?: string;
  lastName?: string;
}

export interface CardCheck {
  verifyUrl: string;
  cardNumber: string;
}

export interface CardBatch {
  kind: CardKind;
  schoolId: string;
  schoolName: string;
  issuedOn: string;
  /** An admit card is per exam; an ID card has no scope. */
  scope?: string;
  /** Last valid day (YYYY-MM-DD), when the card has one. */
  validUntil?: string;
}

interface ActiveCard {
  paperId: string;
}

const WRITES_AT_ONCE = 10;

/** The card that currently stands for this student, so printing a new one withdraws the old. */
export const activeCardKey = (kind: CardKind, studentId: string, scope?: string) =>
  `PAPER_CHECK_ACTIVE#${kind}#${scope ? `${scope}#` : ''}${studentId}`;

/** The number printed beside the code: the first eight hex digits of the card's id. */
export const cardNumberOf = (paperId: string) => paperId.replace(/-/g, '').slice(0, 8).toUpperCase();

/**
 * #2386 — a check code on each printed ID card and admit card. Each print
 * gets a new card id and a public lookup row holding only the school, the
 * kind, the card number, the shortened name and the last valid day; the
 * student's previous card of the same kind (and exam) then reads as revoked.
 * Behind `acadPaperCheckCodes` and the verify settings (`acadDocVerify`).
 * A card whose code cannot be written prints without one rather than failing
 * the batch.
 */
@Injectable()
export class CardCheckService {
  private readonly logger = new Logger(CardCheckService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly verify: DocVerifyIndexService,
  ) {}

  async issue(client: DdbClient, holders: readonly CardHolder[], batch: CardBatch, context: RequestContext): Promise<Map<string, CardCheck>> {
    const out = new Map<string, CardCheck>();
    if (!holders.length) return out;
    if (!(await academicFlagOn('acadPaperCheckCodes', context.tenantId)) || !(await this.verify.docVerifyOn(context.tenantId))) return out;
    const previous = new Map((await this.dynamoDb.batchGetItems<ActiveCard & { entityKey: string }>(
      client, holders.map((h) => ({ tenantId: context.tenantId, entityKey: activeCardKey(batch.kind, h.studentId, batch.scope) })),
    )).map((r) => [r.entityKey, r.paperId]));
    for (let i = 0; i < holders.length; i += WRITES_AT_ONCE) {
      await Promise.all(holders.slice(i, i + WRITES_AT_ONCE).map(async (h) => {
        try {
          const check = await this.one(client, h, batch, previous.get(activeCardKey(batch.kind, h.studentId, batch.scope)), context);
          out.set(h.studentId, check);
        } catch (error) {
          this.logger.warn(`card check: printing a card without a code (${(error as { name?: string }).name ?? 'error'})`);
        }
      }));
    }
    return out;
  }

  private async one(client: DdbClient, h: CardHolder, batch: CardBatch, previousId: string | undefined, context: RequestContext): Promise<CardCheck> {
    const paperId = randomUUID();
    const cardNumber = cardNumberOf(paperId);
    const holderName = shortHolderName(h.firstName, h.lastName);
    const content = { kind: batch.kind, schoolId: batch.schoolId, studentId: h.studentId, cardNumber, scope: batch.scope, validUntil: batch.validUntil };
    const mark = await this.verify.mark(paperId, content);
    await this.verify.put(paperId, context.tenantId, {
      schoolName: batch.schoolName,
      documentType: batch.kind,
      issuedOn: batch.issuedOn,
      contentHash: mark.contentHash,
      paperNumber: cardNumber,
      ...(holderName && { holderName }),
      ...(batch.validUntil && { validUntil: batch.validUntil }),
    });
    const now = new Date().toISOString();
    await this.dynamoDb.putItem(client, {
      tenantId: context.tenantId,
      entityKey: activeCardKey(batch.kind, h.studentId, batch.scope),
      entityType: 'PAPER_CHECK_ACTIVE',
      schoolId: batch.schoolId,
      studentId: h.studentId,
      kind: batch.kind,
      paperId,
      updatedAt: now,
      updatedBy: context.userId,
    });
    if (previousId && previousId !== paperId) await this.verify.setStatus([previousId], context.tenantId, 'revoked');
    return { verifyUrl: mark.url, cardNumber };
  }
}
