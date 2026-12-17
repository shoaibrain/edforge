import { Injectable } from '@nestjs/common';
import type { FinanceApprovalItem, FinanceApprovalKind, FinanceApprovalsResponse } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { RefundRequestEntity } from '../common/entities/refund-request.entity';
import { agreementGsi1sk, type BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { CONCESSION_APPROVER_ROLES } from '../common/utils/concession-approver';

/** The most rows of one kind a single read returns; past it `truncated` is set. */
export const APPROVALS_PER_KIND = 200;

const agreementsOn = () => process.env.BILLING_AGREEMENTS_ENABLED !== 'false';

/**
 * #2200 decision 4 — what waits for a finance approval at one school, in one
 * shape. Read-only: approve and decline stay on each kind's own route, with
 * that route's own permission and approver checks.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async waiting(schoolId: string, context: RequestContext): Promise<FinanceApprovalsResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const kinds: FinanceApprovalKind[] = agreementsOn() ? ['refund', 'agreement'] : ['refund'];
    const base = `/finance/schools/${encodeURIComponent(schoolId)}`;

    const [refunds, agreements, concessionApprover] = await Promise.all([
      queryGSIMatches<RefundRequestEntity>(this.dynamoDBClient, client, 'GSI1', pk, {
        skPrefix: 'REFUND#pending_approval#',
        match: (r) => r.entityType === 'REFUND_REQUEST' && r.schoolId === schoolId && r.status === 'pending_approval',
        limit: APPROVALS_PER_KIND,
      }),
      kinds.includes('agreement')
        ? queryGSIMatches<BillingAgreementEntity>(this.dynamoDBClient, client, 'GSI1', pk, {
            skPrefix: agreementGsi1sk('draft', ''),
            match: (a) => a.entityType === 'AGREEMENT' && a.schoolId === schoolId && a.status === 'draft' && a.isActive !== false,
            limit: APPROVALS_PER_KIND,
          })
        : Promise.resolve(undefined),
      kinds.includes('agreement') ? this.isConcessionApprover(schoolId, context) : Promise.resolve(false),
    ]);

    const items: FinanceApprovalItem[] = [
      ...refunds.items.map((r): FinanceApprovalItem => {
        const path = `${base}/refunds/${encodeURIComponent(r.refundId)}`;
        return {
          kind: 'refund',
          id: r.refundId,
          summary: r.reason,
          studentIds: [r.studentId],
          amount: r.amount,
          currency: r.currency,
          requestedBy: r.requestedBy,
          requestedAt: r.requestedAt,
          canDecide: r.requestedBy !== context.userId,
          approve: { method: 'POST', path: `${path}/approve` },
          decline: { method: 'POST', path: `${path}/reject` },
        };
      }),
      ...(agreements?.items ?? []).map((a): FinanceApprovalItem => {
        const path = `${base}/agreements/${encodeURIComponent(a.agreementId)}`;
        return {
          kind: 'agreement',
          id: a.agreementId,
          summary: a.title,
          studentIds: a.studentIds ?? [],
          currency: a.currency,
          requestedBy: a.createdBy,
          requestedAt: a.createdAt,
          canDecide: concessionApprover,
          approve: { method: 'POST', path: `${path}/activate` },
          decline: { method: 'POST', path: `${path}/cancel` },
        };
      }),
    ].sort((x, y) => x.requestedAt.localeCompare(y.requestedAt) || x.id.localeCompare(y.id));

    const counts: FinanceApprovalsResponse['counts'] = { refund: refunds.items.length };
    if (agreements) counts.agreement = agreements.items.length;
    const truncated = [refunds, agreements].some((r) => !!r && (r.hasMore || !!r.partial));
    return { schoolId, items, counts, kinds, truncated };
  }

  /** The same rule `assertConcessionApprover` applies when the agreement is activated. */
  private async isConcessionApprover(schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    const roles = await this.identityClient.getSchoolRoles(context.userId, schoolId, context);
    return roles.some((role) => CONCESSION_APPROVER_ROLES.has(role));
  }
}
