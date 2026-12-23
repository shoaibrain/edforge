import { Injectable } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { LeaveRequestResponseDto } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities/base.entity';
import type { WithheldSource } from './finance-approvals-reader';

/**
 * #1601 — the school's pending staff leave from identity, read with the
 * caller's own token over API-B, so identity's own rule decides who sees it
 * (TenantAdmin, or the school's Principal / Vice Principal). A 403 is that
 * rule saying no, so the caller is not shown staff leave; any other failure
 * (a 404 included: the school leave list has no not-found case) throws.
 */
@Injectable()
export class IdentityLeaveReader {
  private readonly identityUrl = process.env.IDENTITY_SERVICE_URL || 'http://identity-api.default.sc:3010';

  constructor(private readonly http: HttpClientService) {}

  async pending(schoolId: string, from: string, to: string, context: RequestContext): Promise<LeaveRequestResponseDto[] | WithheldSource> {
    try {
      const r = await this.http.get<{ items: LeaveRequestResponseDto[] }>(
        `${this.identityUrl}/schools/${encodeURIComponent(schoolId)}/leave`,
        { params: { status: 'pending', from, to } },
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role, userName: context.username },
      );
      return r.data?.items ?? [];
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status === 403) return 'not_for_caller';
      throw error;
    }
  }
}
