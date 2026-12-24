import { Injectable, Logger } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';
import type { FeeReminderUnreachable } from '../common/entities/collection-note.entity';

export interface FeeReminderReach {
  inApp: number;
  push: number;
  whatsapp: number;
}

/** Ids only: academics reads every figure it puts in the message back from finance's record. */
export interface FeeReminderDeliveryRequest {
  schoolId: string;
  studentId: string;
  noteId: string;
}

export type FeeReminderDelivery =
  | { status: 'queued' | 'duplicate'; reach: FeeReminderReach }
  /** Asked again about a reminder that is on the WhatsApp list. */
  | { status: 'waiting' }
  | { status: 'reached'; at: string }
  | { status: 'not_reachable'; reason: FeeReminderUnreachable }
  | { status: 'messaging_off' | 'no_family' | 'messaging_unavailable' };

/**
 * #2359 — asks the academics messaging service (`POST /messages/fee-reminders`)
 * to deliver a reminder finance has already recorded, under the caller's own
 * token, so academics checks the caller's role at the school again. Only ids
 * cross: academics reads the bills and amounts from
 * `GET /finance/schools/{schoolId}/fee-reminders/{noteId}`, and the note id
 * is its dedupe key, so a repeat call sends nothing new.
 */
@Injectable()
export class FeeReminderMessagingClient {
  private readonly logger = new Logger(FeeReminderMessagingClient.name);

  constructor(private readonly http: HttpClientService) {}

  async deliver(request: FeeReminderDeliveryRequest, context: RequestContext): Promise<FeeReminderDelivery> {
    const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
    try {
      const response = await this.http.post<{ status: string; reach?: FeeReminderReach; at?: string; reason?: FeeReminderUnreachable }>(
        `${academicsUrl}/messages/fee-reminders`,
        request,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      const body = response.data;
      if ((body?.status === 'queued' || body?.status === 'duplicate') && body.reach) return { status: body.status, reach: body.reach };
      if (body?.status === 'waiting') return { status: 'waiting' };
      if (body?.status === 'reached' && body.at) return { status: 'reached', at: body.at };
      if (body?.status === 'not_reachable' && body.reason) return { status: 'not_reachable', reason: body.reason };
      if (body?.status === 'no_family') return { status: 'no_family' };
      if (body?.status === 'disabled') return { status: 'messaging_off' };
      this.logger.warn({ action: 'fee_reminder.unexpected_answer', status: body?.status });
      return { status: 'messaging_unavailable' };
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      // A switched-off route answers a bare 404; a 404 with a code (no such reminder or student) is a failure.
      const code = (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
      if (status === 404 && !code) return { status: 'messaging_off' };
      this.logger.warn({ action: 'fee_reminder.delivery_failed', status, reason: error instanceof Error ? error.message : 'unknown' });
      return { status: 'messaging_unavailable' };
    }
  }
}
