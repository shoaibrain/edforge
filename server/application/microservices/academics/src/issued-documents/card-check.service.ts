import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { academicFlagOn, shortHolderName } from '@app/common-utils';
import type { CheckablePaperType } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { DocVerifyIndexService, type SchoolHead } from './doc-verify-index.service';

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
  head?: SchoolHead;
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
 * A card never prints without its code while codes are on: if one cannot be
 * written the whole print is refused (503 CHECK_CODE_UNAVAILABLE), and no
 * earlier card is withdrawn.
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
    const written: Array<CardCheck & { studentId: string; paperId: string }> = [];
    let failure: string | undefined;
    for (let i = 0; i < holders.length && !failure; i += WRITES_AT_ONCE) {
      await Promise.all(holders.slice(i, i + WRITES_AT_ONCE).map(async (h) => {
        try {
          written.push(await this.index(h, batch, context));
        } catch (error) {
          failure = (error as { name?: string }).name ?? 'error';
        }
      }));
    }
    if (failure) {
      this.logger.error(`card check: print refused, a code could not be written (${failure})`);
      await Promise.all(written.map((w) => this.verify.discard(w.paperId, context.tenantId)));
      throw new ServiceUnavailableException({ code: 'CHECK_CODE_UNAVAILABLE', message: 'The cards could not be given their check codes, so none were printed. Try again.' });
    }
    // Every code exists: now this print stands for each student and the earlier cards are withdrawn.
    for (let i = 0; i < written.length; i += WRITES_AT_ONCE) {
      await Promise.all(written.slice(i, i + WRITES_AT_ONCE).map(async (w) => {
        try {
          await this.replace(client, w.studentId, w.paperId, batch, previous.get(activeCardKey(batch.kind, w.studentId, batch.scope)), context);
        } catch (error) {
          this.logger.warn(`card check: an earlier card may still check as valid (${(error as { name?: string }).name ?? 'error'})`);
        }
      }));
    }
    for (const w of written) out.set(w.studentId, { verifyUrl: w.verifyUrl, cardNumber: w.cardNumber });
    return out;
  }

  private async index(h: CardHolder, batch: CardBatch, context: RequestContext): Promise<CardCheck & { studentId: string; paperId: string }> {
    const paperId = randomUUID();
    const cardNumber = cardNumberOf(paperId);
    const holderName = shortHolderName(h.firstName, h.lastName);
    const content = { kind: batch.kind, schoolId: batch.schoolId, studentId: h.studentId, cardNumber, scope: batch.scope, validUntil: batch.validUntil };
    const mark = await this.verify.mark(paperId, content);
    await this.verify.put(paperId, context.tenantId, {
      schoolName: batch.schoolName,
      ...batch.head,
      documentType: batch.kind,
      issuedOn: batch.issuedOn,
      contentHash: mark.contentHash,
      paperNumber: cardNumber,
      ...(holderName && { holderName }),
      ...(batch.validUntil && { validUntil: batch.validUntil }),
    });
    return { studentId: h.studentId, paperId, verifyUrl: mark.url, cardNumber };
  }

  private async replace(client: DdbClient, studentId: string, paperId: string, batch: CardBatch, previousId: string | undefined, context: RequestContext): Promise<void> {
    await this.dynamoDb.putItem(client, {
      tenantId: context.tenantId,
      entityKey: activeCardKey(batch.kind, studentId, batch.scope),
      entityType: 'PAPER_CHECK_ACTIVE',
      schoolId: batch.schoolId,
      studentId,
      kind: batch.kind,
      paperId,
      updatedAt: new Date().toISOString(),
      updatedBy: context.userId,
    });
    if (previousId && previousId !== paperId) await this.verify.setStatus([previousId], context.tenantId, 'revoked');
  }

}
