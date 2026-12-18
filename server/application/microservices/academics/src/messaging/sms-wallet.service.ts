import { ConflictException, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, runtimeFlags } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { chargeItems, sendCharge, SMS_WALLET_ENTRY_PREFIX, SMS_WALLET_KEY } from './sms-wallet-rules';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** The academics runtime-flag key holding the price of one SMS part in paisa (provider cost plus margin, owner-set). */
export const SMS_PRICE_KEY = 'smsPricePaisaPerSegment';

export interface SmsWalletBalance {
  balancePaisa: number;
  updatedAt?: string;
}

export interface SmsWalletEntry {
  kind: 'TOP_UP' | 'SEND_CHARGE';
  amountPaisa: number;
  at: string;
  sendId?: string;
  messages?: number;
  segments?: number;
  reference?: string;
}

export interface PlannedSmsCharge {
  messages: number;
  segments: number;
  pricePaisaPerSegment: number;
  amountPaisa: number;
  /** Put these in the send's own transaction, right after the send row. */
  items: TransactItem[];
}

/**
 * #1933 (C2.3) — the school's prepaid SMS wallet. Off unless `acadSmsWallet`
 * is on for the tenant. A send that will hand texts to an SMS provider is
 * charged in its own transaction: the balance must cover every part of every
 * text, or the send is refused whole. Top-ups are recorded only by the owner
 * (scripts/sms/wallet.ts). Rows and rules: sms-wallet-rules.ts.
 *
 * There is no SMS provider yet (C2.2/C2.4), so `deliveryAvailable` is false
 * and no send is charged today: an eligible text stays `not_sent`.
 */
@Injectable()
export class SmsWalletService {
  constructor(private readonly dynamoDb: DynamoDBClientService) {}

  /** True once a provider adapter can actually hand texts over. None exists yet. */
  deliveryAvailable(): boolean {
    return false;
  }

  /** The tenant's price per SMS part, tenant key over global; undefined unless a whole number of paisa above 0. */
  async pricePaisaPerSegment(tenantId: string): Promise<number | undefined> {
    const flags = await runtimeFlags().forService('academics');
    const raw = String(flags[`${SMS_PRICE_KEY}@tenant:${tenantId}`] ?? flags[SMS_PRICE_KEY] ?? '').trim();
    return /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : undefined;
  }

  async balance(client: DynamoDBDocumentClient, context: RequestContext): Promise<SmsWalletBalance> {
    const row = await this.dynamoDb.getItem<{ balancePaisa?: number; updatedAt?: string }>(client, context.tenantId, SMS_WALLET_KEY);
    return { balancePaisa: row?.balancePaisa ?? 0, ...(row?.updatedAt && { updatedAt: row.updatedAt }) };
  }

  /** Newest ledger entries first, at most `limit`. */
  async entries(client: DynamoDBDocumentClient, context: RequestContext, limit = 50): Promise<SmsWalletEntry[]> {
    const r = await this.dynamoDb.query<SmsWalletEntry & { entityKey: string }>(client, context.tenantId, SMS_WALLET_ENTRY_PREFIX, undefined, undefined, undefined, limit);
    return r.items.map(({ kind, amountPaisa, at, sendId, messages, segments, reference }) => ({
      kind, amountPaisa, at, ...(sendId && { sendId }), ...(messages !== undefined && { messages }), ...(segments !== undefined && { segments }), ...(reference && { reference }),
    }));
  }

  /**
   * The charge for the rendered `texts` of one send (one per recipient), or
   * null when the send is not charged (wallet off, no provider, nothing to send). Refuses with 409 when
   * no price is set or the balance read now does not cover it; the condition in
   * the items refuses it again at commit if a concurrent send spent it first.
   */
  async planCharge(
    client: DynamoDBDocumentClient, context: RequestContext, send: { sendId: string; schoolId: string; texts: readonly string[] }, now: Date,
  ): Promise<PlannedSmsCharge | null> {
    if (send.texts.length === 0 || !this.deliveryAvailable() || !(await academicFlagOn('acadSmsWallet', context.tenantId))) return null;
    const price = await this.pricePaisaPerSegment(context.tenantId);
    if (price === undefined) {
      throw new ConflictException({ code: 'SMS_PRICE_NOT_SET', message: 'Texts cannot be sent until the SMS price is set', meta: { flag: SMS_PRICE_KEY } });
    }
    const { messages, segments, amountPaisa } = sendCharge(send.texts, price);
    const { balancePaisa } = await this.balance(client, context);
    if (balancePaisa < amountPaisa) throw insufficient(amountPaisa, balancePaisa);
    const items = chargeItems(
      this.dynamoDb.getTableName(), context.tenantId,
      { sendId: send.sendId, schoolId: send.schoolId, messages, segments, pricePaisaPerSegment: price, amountPaisa },
      now.toISOString(), randomUUID(), context.userId,
    ) as TransactItem[];
    return { messages, segments, pricePaisaPerSegment: price, amountPaisa, items };
  }
}

export function insufficient(neededPaisa: number, balancePaisa?: number): ConflictException {
  return new ConflictException({
    code: 'SMS_WALLET_INSUFFICIENT',
    message: 'The SMS balance does not cover these texts; nothing was sent',
    meta: { neededPaisa, ...(balancePaisa !== undefined && { balancePaisa }) },
  });
}
