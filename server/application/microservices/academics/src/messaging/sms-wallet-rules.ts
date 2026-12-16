/**
 * #1933 (C2.3) — the school's prepaid SMS wallet: the rules and the rows, with
 * no framework imports, so the owner's top-up script (scripts/sms/wallet.ts)
 * writes exactly what the academics service reads.
 *
 * Rows live in the tenant's own partition of the academics table:
 * - `SMS_WALLET`: `balancePaisa` (whole paisa; NPR 1 = 100 paisa), moved only
 *   by `ADD` so concurrent sends and top-ups never lose an update;
 * - `SMS_WALLET#ENTRY#{countdown}#{id}`: one ledger entry per top-up or charge,
 *   with a signed `amountPaisa`, newest first; the wallet balance is the sum of
 *   its entries;
 * - `SMS_WALLET#TOPUP#{referenceDigest}`: makes one payment reference record
 *   one top-up only.
 * EdForge never fronts money: a charge is conditional on the balance covering
 * it, in the same transaction as the send row, so a refused charge sends nothing.
 */
import { createHash } from 'crypto';

export const SMS_WALLET_KEY = 'SMS_WALLET';
export const SMS_WALLET_ENTRY_PREFIX = 'SMS_WALLET#ENTRY#';
export const SMS_WALLET_TOPUP_PREFIX = 'SMS_WALLET#TOPUP#';
/** One top-up is at most NPR 500,000: a typo guard, not a business limit. */
export const MAX_TOPUP_PAISA = 50_000_000;

/** Newest first: the time counted down from a fixed ceiling, as the message inbox does. */
export function walletEntryKey(at: string, entryId: string): string {
  return `${SMS_WALLET_ENTRY_PREFIX}${String(9_999_999_999_999 - Date.parse(at)).padStart(13, '0')}#${entryId}`;
}

export type SmsWalletEntryKind = 'TOP_UP' | 'SEND_CHARGE';

/** GSM 03.38 basic set; anything else (Devanagari included) makes the text UCS-2. */
const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
/** Extension characters: legal in GSM-7, two septets each. */
const GSM_EXTENDED = new Set('^{}\\[~]|€');

/**
 * Billable parts of one text: GSM-7 is 160 septets alone or 153 per part;
 * UCS-2 (any Nepali character) is 70 alone or 67 per part. Empty text is one part.
 */
export function smsSegments(text: string): number {
  const chars = [...text];
  const gsm = chars.every((c) => GSM_BASIC.has(c) || GSM_EXTENDED.has(c));
  if (gsm) {
    const septets = chars.reduce((n, c) => n + (GSM_EXTENDED.has(c) ? 2 : 1), 0);
    return septets <= 160 ? 1 : Math.ceil(septets / 153);
  }
  // UCS-2 counts UTF-16 code units: a character outside the BMP takes two.
  const units = text.length;
  return units <= 70 ? 1 : Math.ceil(units / 67);
}

/** The parts and the charge, in whole paisa, of the rendered texts of one send: every part of every text is paid for. */
export function sendCharge(texts: readonly string[], pricePaisaPerSegment: number): { messages: number; segments: number; amountPaisa: number } {
  if (!Number.isInteger(pricePaisaPerSegment) || pricePaisaPerSegment <= 0) throw new Error('price must be a positive whole number of paisa');
  const segments = texts.reduce((n, t) => n + smsSegments(t), 0);
  return { messages: texts.length, segments, amountPaisa: segments * pricePaisaPerSegment };
}

/** Whole paisa from a rupee amount written with at most two decimals ("1500", "1500.5", "1500.50"). */
export function paisaFromNpr(text: string): number {
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec((text ?? '').trim());
  if (!m) throw new Error('amount must be rupees with at most two decimals, e.g. 1500 or 1500.50');
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

export function topUpReferenceDigest(tenantId: string, reference: string): string {
  return createHash('sha256').update(`${tenantId}\u0000${reference.trim().toLowerCase()}`).digest('hex').slice(0, 32);
}

type Item = Record<string, unknown>;

/**
 * The transaction items of one charge: the balance moves down only if it
 * covers the charge (the condition is what keeps EdForge from fronting money),
 * and one ledger entry. Put them in the same transaction as the send row.
 */
export function chargeItems(
  table: string, tenantId: string, charge: { sendId: string; schoolId: string; messages: number; segments: number; pricePaisaPerSegment: number; amountPaisa: number },
  at: string, entryId: string, by: string,
): Item[] {
  if (!Number.isInteger(charge.amountPaisa) || charge.amountPaisa <= 0) throw new Error('a charge must be a positive whole number of paisa');
  return [
    { Update: {
      TableName: table,
      Key: { tenantId, entityKey: SMS_WALLET_KEY },
      ConditionExpression: 'balancePaisa >= :amount',
      UpdateExpression: 'ADD balancePaisa :debit SET updatedAt = :at',
      ExpressionAttributeValues: { ':amount': charge.amountPaisa, ':debit': -charge.amountPaisa, ':at': at },
    } },
    { Put: {
      TableName: table,
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: {
        tenantId, entityKey: walletEntryKey(at, entryId), entityType: 'SMS_WALLET_ENTRY',
        kind: 'SEND_CHARGE' satisfies SmsWalletEntryKind, amountPaisa: -charge.amountPaisa,
        sendId: charge.sendId, schoolId: charge.schoolId, messages: charge.messages, segments: charge.segments,
        pricePaisaPerSegment: charge.pricePaisaPerSegment, at, by,
      },
    } },
  ];
}

/**
 * The transaction items of one owner top-up: the balance goes up (the wallet
 * row is created on the first one), one ledger entry, and the reference lock
 * so the same payment cannot be recorded twice.
 */
export function topUpItems(
  table: string, tenantId: string, topUp: { amountPaisa: number; reference: string; method: 'cash' | 'bank' | 'cheque' | 'other' },
  at: string, entryId: string, actor: string,
): Item[] {
  if (!Number.isInteger(topUp.amountPaisa) || topUp.amountPaisa <= 0 || topUp.amountPaisa > MAX_TOPUP_PAISA) {
    throw new Error(`a top-up must be from 1 paisa to ${MAX_TOPUP_PAISA / 100} rupees`);
  }
  const reference = (topUp.reference ?? '').trim();
  if (!reference || reference.length > 100) throw new Error('a payment reference of 1 to 100 characters is required');
  const entityKey = walletEntryKey(at, entryId);
  return [
    { Update: {
      TableName: table,
      Key: { tenantId, entityKey: SMS_WALLET_KEY },
      UpdateExpression: 'ADD balancePaisa :credit SET updatedAt = :at, entityType = if_not_exists(entityType, :type), createdAt = if_not_exists(createdAt, :at)',
      ExpressionAttributeValues: { ':credit': topUp.amountPaisa, ':at': at, ':type': 'SMS_WALLET' },
    } },
    { Put: {
      TableName: table,
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: {
        tenantId, entityKey, entityType: 'SMS_WALLET_ENTRY', kind: 'TOP_UP' satisfies SmsWalletEntryKind,
        amountPaisa: topUp.amountPaisa, paymentMethod: topUp.method, reference, at, by: `owner:${actor}`,
      },
    } },
    { Put: {
      TableName: table,
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: { tenantId, entityKey: `${SMS_WALLET_TOPUP_PREFIX}${topUpReferenceDigest(tenantId, reference)}`, entityType: 'SMS_WALLET_TOPUP_LOCK', entryKey: entityKey, at },
    } },
  ];
}
