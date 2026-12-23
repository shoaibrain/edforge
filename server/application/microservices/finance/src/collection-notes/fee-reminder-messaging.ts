import { Injectable, Logger } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';

export interface FeeReminderReach {
  inApp: number;
  push: number;
  whatsapp: number;
}

export interface FeeReminderDeliveryRequest {
  schoolId: string;
  studentId: string;
  dedupeKey: string;
  currency?: string;
  totalPaisa: number;
  bills: Array<{ invoiceNumber: string; amountDuePaisa: number; dueDate?: string }>;
}

export type FeeReminderDelivery =
  | { status: 'queued' | 'duplicate'; reach: FeeReminderReach }
  | { status: 'messaging_off' | 'no_family' | 'messaging_unavailable' };

/**
 * #2359 — hands a fee reminder to the academics messaging service
 * (`POST /messages/fee-reminders`) under the caller's own token, so academics
 * checks the caller's role at the school again. Finance never reads the
 * academics table. Academics renders the words from the figures, so no free
 * text crosses, and its dedupe key makes a repeat call send nothing new.
 */
@Injectable()
export class FeeReminderMessagingClient {
  private readonly logger = new Logger(FeeReminderMessagingClient.name);

  constructor(private readonly http: HttpClientService) {}

  async deliver(request: FeeReminderDeliveryRequest, context: RequestContext): Promise<FeeReminderDelivery> {
    const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
    try {
      const response = await this.http.post<{ status: string; reach?: FeeReminderReach }>(
        `${academicsUrl}/messages/fee-reminders`,
        request,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      const body = response.data;
      if ((body?.status === 'queued' || body?.status === 'duplicate') && body.reach) return { status: body.status, reach: body.reach };
      if (body?.status === 'no_family') return { status: 'no_family' };
      if (body?.status === 'disabled') return { status: 'messaging_off' };
      this.logger.warn({ action: 'fee_reminder.unexpected_answer', status: body?.status });
      return { status: 'messaging_unavailable' };
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      if (status === 404) return { status: 'messaging_off' };
      this.logger.warn({ action: 'fee_reminder.delivery_failed', status, reason: error instanceof Error ? error.message : 'unknown' });
      return { status: 'messaging_unavailable' };
    }
  }
}
