import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { academicFlagOn, shortHolderName } from '@app/common-utils';
import type { CheckablePaperType } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { DocVerifyIndexService, type SchoolHead } from './doc-verify-index.service';

type DdbClient = Awaited<ReturnType<DynamoDBClientService['getClient']>>;
type CardKind = Extract<CheckablePaperType, 'student_id_card' | 'staff_id_card' | 'admit_card'>;

export interface CardHolder {
  /** The student's id, or the staff member's for a staff card. */
  holderId: string;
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
  /** A card was lost: print a new one and cancel the one before it. */
  replace?: boolean;
}

interface ActiveCard {
  paperId: string;
  contentHash?: string;
  /** Being cancelled: never printed again. */
  cancelling?: boolean;
}

const WRITES_AT_ONCE = 10;

type Written = CardCheck & { holderId: string; paperId: string; contentHash: string; before?: ActiveCard };

const cardContent = (h: CardHolder, batch: CardBatch, cardNumber: string) => ({
  kind: batch.kind, schoolId: batch.schoolId, holderId: h.holderId, holderName: shortHolderName(h.firstName, h.lastName),
  cardNumber, scope: batch.scope, validUntil: batch.validUntil,
});

/** The card that currently stands for this holder, so it can be reprinted or cancelled. */
export const activeCardKey = (kind: CardKind, holderId: string, scope?: string) =>
  `PAPER_CHECK_ACTIVE#${kind}#${scope ? `${scope}#` : ''}${holderId}`;

/** The number printed beside the code: the first eight hex digits of the card's id. */
export const cardNumberOf = (paperId: string) => paperId.replace(/-/g, '').slice(0, 8).toUpperCase();

/**
 * #2386 — a check code on each printed ID card and admit card. The public row
 * holds only the school, the kind, the card number, the shortened name and
 * the last valid day. Printing the same card again (or opening it to look)
 * gives the same number and code; a new number is issued only when what the
 * card says changes or it is replaced as lost, and the one before then reads
 * as revoked. Behind `acadPaperCheckCodes` and the verify settings
 * (`acadDocVerify`). A card never prints without its code while codes are on:
 * if one cannot be written the whole print is refused (503
 * CHECK_CODE_UNAVAILABLE), and no earlier card is withdrawn.
 */
@Injectable()
export class CardCheckService {
  private readonly logger = new Logger(CardCheckService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly verify: DocVerifyIndexService,
  ) {}

  /** Each holder's code and card number, keyed by holder id; empty while codes are off. */
  async issue(client: DdbClient, holders: readonly CardHolder[], batch: CardBatch, context: RequestContext): Promise<Map<string, CardCheck>> {
    const out = new Map<string, CardCheck>();
    if (!holders.length) return out;
    if (!(await academicFlagOn('acadPaperCheckCodes', context.tenantId)) || !(await this.verify.docVerifyOn(context.tenantId))) return out;
    const previous = new Map((await this.dynamoDb.batchGetItems<ActiveCard & { entityKey: string }>(
      client, holders.map((h) => ({ tenantId: context.tenantId, entityKey: activeCardKey(batch.kind, h.holderId, batch.scope) })), true,
    )).map((r) => [r.entityKey, r]));
    const written: Written[] = [];
    let failure: string | undefined;
    for (let i = 0; i < holders.length && !failure; i += WRITES_AT_ONCE) {
      await Promise.all(holders.slice(i, i + WRITES_AT_ONCE).map(async (h) => {
        try {
          const before = previous.get(activeCardKey(batch.kind, h.holderId, batch.scope));
          const standing = before && !batch.replace && !before.cancelling ? await this.standing(h, batch, before) : undefined;
          if (standing) out.set(h.holderId, standing);
          else written.push(await this.index(client, h, batch, before, context));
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
    // Every code exists: now these prints stand and the cards before them are cancelled.
    // A failed one's new row is kept: its pointer write may have committed.
    for (let i = 0; i < written.length; i += WRITES_AT_ONCE) {
      await Promise.all(written.slice(i, i + WRITES_AT_ONCE).map(async (w) => {
        try {
          await this.supersede(client, w, batch, context);
        } catch (error) {
          failure = (error as { name?: string }).name ?? 'error';
        }
      }));
    }
    if (failure) {
      this.logger.error(`card check: print refused, an earlier card could not be replaced (${failure})`);
      throw new ServiceUnavailableException({ code: 'CARD_NOT_CANCELLED', message: 'An earlier card could not be cancelled, so no cards were printed. Try again.' });
    }
    for (const w of written) out.set(w.holderId, { verifyUrl: w.verifyUrl, cardNumber: w.cardNumber });
    return out;
  }

  /** The card already issued, if it still says what this print would say. */
  private async standing(h: CardHolder, batch: CardBatch, before: ActiveCard): Promise<CardCheck | undefined> {
    const cardNumber = cardNumberOf(before.paperId);
    const mark = await this.verify.mark(before.paperId, cardContent(h, batch, cardNumber));
    return mark.contentHash === before.contentHash ? { verifyUrl: mark.url, cardNumber } : undefined;
  }

  private async index(client: DdbClient, h: CardHolder, batch: CardBatch, before: ActiveCard | undefined, context: RequestContext): Promise<Written> {
    const paperId = randomUUID();
    const cardNumber = cardNumberOf(paperId);
    const holderName = shortHolderName(h.firstName, h.lastName);
    const mark = await this.verify.mark(paperId, cardContent(h, batch, cardNumber));
    // Offboarding finds the public row through this marker, so it is written first.
    await this.dynamoDb.putItem(client, {
      tenantId: context.tenantId,
      entityKey: `ISSUED_DOCUMENT#${batch.kind}#${paperId}`,
      entityType: 'ISSUED_DOCUMENT',
    });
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
    return { holderId: h.holderId, paperId, contentHash: mark.contentHash, before, verifyUrl: mark.url, cardNumber };
  }

  /**
   * Marks the earlier card, cancels it, then points the holder at the new one.
   * The mark comes first so a cancel that commits but errors is never
   * reprinted; each write names the card it replaces, so of two prints at once
   * only one stands.
   */
  private async supersede(client: DdbClient, w: Written, batch: CardBatch, context: RequestContext): Promise<void> {
    const point = (card: ActiveCard, previous: string | undefined) => this.dynamoDb.putItem(client, {
      tenantId: context.tenantId,
      entityKey: activeCardKey(batch.kind, w.holderId, batch.scope),
      entityType: 'PAPER_CHECK_ACTIVE',
      schoolId: batch.schoolId,
      holderId: w.holderId,
      kind: batch.kind,
      paperId: card.paperId,
      ...(card.contentHash && { contentHash: card.contentHash }),
      ...(card.cancelling && { cancelling: true }),
      updatedAt: new Date().toISOString(),
      updatedBy: context.userId,
    }, previous ? 'paperId = :previous' : 'attribute_not_exists(entityKey)', undefined, previous ? { ':previous': previous } : undefined);
    if (!w.before) return point(w, undefined);
    await point({ ...w.before, cancelling: true }, w.before.paperId);
    await this.verify.setStatus([w.before.paperId], context.tenantId, 'revoked');
    await point(w, w.before.paperId);
  }
}
