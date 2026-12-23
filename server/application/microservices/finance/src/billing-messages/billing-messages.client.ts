import { Injectable, Logger } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';
import type { BillingDocumentKind, BillingMessageRecipient, SendDelivery } from './billing-message-state';

export interface BillingReach { inApp: number; push: number; whatsapp: number }

/** Ids only: academics reads every figure it puts in the message back from finance's record. */
export interface BillingMessageRequest {
  schoolId: string;
  studentId: string;
  kind: BillingDocumentKind;
  documentId: string;
  messageId: string;
}

export type BillingMessageDelivery =
  | { status: 'queued' | 'duplicate'; sendIds: string[]; reach: BillingReach; recipients: BillingMessageRecipient[] }
  | { status: 'messaging_off' | 'no_family' | 'messaging_unavailable' };

/** Academics reads at most this many sends per call. */
export const DELIVERY_READ_BATCH = 100;

/**
 * #2360 — the academics messaging routes for invoice and receipt messages
 * (`/messages/billing-documents`), called under the caller's own token so
 * academics checks the caller's role at the school again. Finance never
 * reads the academics table. Only ids cross on a send: academics reads the
 * figures from `GET /finance/schools/{schoolId}/billing-messages/{kind}/{id}/{messageId}`
 * and writes the words from them.
 */
@Injectable()
export class BillingMessagesClient {
  private readonly logger = new Logger(BillingMessagesClient.name);

  constructor(private readonly http: HttpClientService) {}

  private base(): string {
    return process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
  }

  private headers(context: RequestContext) {
    return { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
  }

  async send(request: BillingMessageRequest, context: RequestContext): Promise<BillingMessageDelivery> {
    try {
      const response = await this.http.post<{ status: string; sendIds?: string[]; reach?: BillingReach; recipients?: BillingMessageRecipient[] }>(
        `${this.base()}/messages/billing-documents`, request, {}, this.headers(context),
      );
      const body = response.data;
      if ((body?.status === 'queued' || body?.status === 'duplicate') && body.reach && Array.isArray(body.sendIds) && Array.isArray(body.recipients)) {
        return { status: body.status, sendIds: body.sendIds, reach: body.reach, recipients: body.recipients };
      }
      if (body?.status === 'no_family') return { status: 'no_family' };
      if (body?.status === 'disabled') return { status: 'messaging_off' };
      this.logger.warn({ action: 'billing_message.unexpected_answer', status: body?.status });
      return { status: 'messaging_unavailable' };
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      // A switched-off route answers a bare 404; a 404 with a code (no such send or student) is a failure.
      const code = (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
      if (status === 404 && !code) return { status: 'messaging_off' };
      this.logger.warn({ action: 'billing_message.send_failed', status, reason: error instanceof Error ? error.message : 'unknown' });
      return { status: 'messaging_unavailable' };
    }
  }

  /** Each send's delivery; undefined when messaging is off or cannot be reached. */
  async delivery(schoolId: string, sendIds: string[], context: RequestContext): Promise<Map<string, SendDelivery> | undefined> {
    const out = new Map<string, SendDelivery>();
    try {
      for (let i = 0; i < sendIds.length; i += DELIVERY_READ_BATCH) {
        const batch = sendIds.slice(i, i + DELIVERY_READ_BATCH);
        const query = new URLSearchParams({ schoolId, sendIds: batch.join(',') });
        const response = await this.http.get<{ items?: SendDelivery[] }>(`${this.base()}/messages/billing-documents/delivery?${query.toString()}`, {}, this.headers(context));
        for (const item of response.data?.items ?? []) out.set(item.sendId, item);
      }
      return out;
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      if (status !== 404) this.logger.warn({ action: 'billing_message.delivery_read_failed', status, reason: error instanceof Error ? error.message : 'unknown' });
      return undefined;
    }
  }
}
