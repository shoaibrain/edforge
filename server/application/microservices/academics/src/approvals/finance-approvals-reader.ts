import { Injectable } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';

export interface FinanceApprovalAction { method: 'POST' | 'PATCH'; path: string }

/** One item of finance's `GET /finance/schools/:schoolId/approvals` (#2229). */
export interface FinanceApprovalItem {
  kind: string;
  id: string;
  summary?: string;
  studentIds?: string[];
  amount?: number;
  currency?: string;
  requestedBy?: string;
  requestedAt?: string;
  canApprove?: boolean;
  canDecline?: boolean;
  approve?: FinanceApprovalAction;
  decline?: FinanceApprovalAction;
}

/**
 * #1601 — what waits for approval in finance (refunds, draft agreements),
 * read with the caller's own token over API-B, so finance's own guards and
 * switch (`finApprovalsRead`) decide who sees it. Null when finance refuses
 * the caller or the switch is off.
 */
@Injectable()
export class FinanceApprovalsReader {
  private readonly financeUrl = process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010';

  constructor(private readonly http: HttpClientService) {}

  async waiting(schoolId: string, context: RequestContext): Promise<FinanceApprovalItem[] | null> {
    try {
      const r = await this.http.get<{ items?: FinanceApprovalItem[] }>(
        `${this.financeUrl}/finance/schools/${encodeURIComponent(schoolId)}/approvals`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role, userName: context.username },
      );
      return Array.isArray(r.data?.items) ? r.data.items : [];
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status === 403 || status === 404) return null;
      throw error;
    }
  }
}
