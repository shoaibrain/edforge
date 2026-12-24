import { Injectable, Logger } from '@nestjs/common';
import { financeSwitchOn } from '../common/flags/finance-flags';
import type { FinanceApprovalItem, FinanceApprovalKind, FinanceApprovalsResponse } from '@aibrains/shared-types';
import { MONEY_REQUEST_KINDS } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { RefundRequestEntity } from '../common/entities/refund-request.entity';
import { agreementGsi1sk, type BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { CONCESSION_APPROVER_ROLES } from '../common/utils/concession-approver';
import { moneyRulesOn, moneyStanding } from '../common/utils/money-approval';
import type { MoneyRequestEntity } from '../common/entities/money-request.entity';

/** The most rows of one kind a single read returns; past it `truncated` is set. */
export const APPROVALS_PER_KIND = 200;


/**
 * #2200 decision 4 — what waits for a finance approval at one school, in one
 * shape. Read-only: approve and decline stay on each kind's own route, with
 * that route's own permission and approver checks. While finMoneyApprovals
 * is on (#2357) it also lists the money requests, and only a Principal at the
 * school may approve or decline anything here.
 */
@Injectable()
export class ApprovalsService {
  private readonly logger = new Logger(ApprovalsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async waiting(schoolId: string, context: RequestContext): Promise<FinanceApprovalsResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const rulesOn = await moneyRulesOn(context);
    const kinds: FinanceApprovalKind[] = [
      'refund',
      ...((await financeSwitchOn('finAgreements', context.tenantId)) ? (['agreement'] as const) : []),
      ...(rulesOn ? MONEY_REQUEST_KINDS : []),
    ];
    const base = `/finance/schools/${encodeURIComponent(schoolId)}`;

    const [refunds, agreements, requests] = await Promise.all([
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
      rulesOn
        ? queryGSIMatches<MoneyRequestEntity>(this.dynamoDBClient, client, 'GSI1', pk, {
            skPrefix: 'MONEY_REQUEST#pending#',
            match: (r) => r.entityType === 'MONEY_REQUEST' && r.schoolId === schoolId && r.status === 'pending',
            limit: APPROVALS_PER_KIND,
          })
        : Promise.resolve(undefined),
    ]);
    const hasAgreements = (agreements?.items.length ?? 0) > 0;
    const [billingApprove, billingManage, concessionApprover, standing] = await Promise.all([
      refunds.items.length > 0 ? this.allowed('approve', schoolId, context) : Promise.resolve(false),
      hasAgreements ? this.allowed('manage', schoolId, context) : Promise.resolve(false),
      hasAgreements ? this.isConcessionApprover(schoolId, context) : Promise.resolve(false),
      rulesOn ? this.standing(schoolId, context) : Promise.resolve(null),
    ]);
    const principal = standing === 'principal';
    const refundApprover = rulesOn ? billingApprove && principal : billingApprove;
    const isAdmin = context.role === 'TenantAdmin';
    const mayApproveOwn = (requestedBy: string) => isAdmin || requestedBy !== context.userId;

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
          ...(r.paymentId ? { targetId: r.paymentId } : {}),
          canApprove: refundApprover && mayApproveOwn(r.requestedBy),
          canDecline: refundApprover,
          approve: { method: 'POST', path: `${path}/approve` },
          decline: { method: 'POST', path: `${path}/reject` },
          ...(rulesOn
            ? { canWithdraw: r.requestedBy === context.userId, withdraw: { method: 'POST' as const, path: `${path}/withdraw` } }
            : {}),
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
          canApprove: billingManage && concessionApprover,
          canDecline: billingManage,
          approve: { method: 'POST', path: `${path}/activate` },
          decline: { method: 'POST', path: `${path}/cancel` },
        };
      }),
      ...(requests?.items ?? []).map((m): FinanceApprovalItem => {
        const path = `${base}/money-requests/${encodeURIComponent(m.requestId)}`;
        return {
          kind: m.kind,
          id: m.requestId,
          summary: m.reason,
          studentIds: m.studentIds ?? [],
          ...(m.targetId ? { targetId: m.targetId } : {}),
          amount: m.amount,
          currency: m.currency,
          requestedBy: m.requestedBy,
          requestedAt: m.requestedAt,
          canApprove: principal && mayApproveOwn(m.requestedBy),
          canDecline: principal,
          canWithdraw: m.requestedBy === context.userId,
          approve: { method: 'POST', path: `${path}/approve` },
          decline: { method: 'POST', path: `${path}/decline` },
          withdraw: { method: 'POST', path: `${path}/withdraw` },
        };
      }),
    ].sort((x, y) => x.requestedAt.localeCompare(y.requestedAt) || x.id.localeCompare(y.id));

    const counts: FinanceApprovalsResponse['counts'] = { refund: refunds.items.length };
    if (agreements) counts.agreement = agreements.items.length;
    if (requests) {
      for (const kind of MONEY_REQUEST_KINDS) {
        counts[kind] = requests.items.filter((m) => m.kind === kind).length;
      }
    }
    const truncated = [refunds, agreements, requests].some((r) => !!r && (r.hasMore || !!r.partial));
    return { schoolId, items, counts, kinds, truncated };
  }

  /** The permission the kind's own approve or decline route requires; the check already fails closed. */
  private async allowed(action: 'approve' | 'manage', schoolId: string, context: RequestContext): Promise<boolean> {
    return (await this.identityClient.checkPermission(context.userId, 'billing', action, schoolId, context)).allowed === true;
  }

  /** The caller's standing for money approvals; an identity failure reads as no approval. */
  private async standing(schoolId: string, context: RequestContext) {
    try {
      return await moneyStanding(this.identityClient, schoolId, context);
    } catch (err) {
      this.logger.warn(`approvals: school roles unavailable, nothing shown as approvable: ${err instanceof Error ? err.message : String(err)}`);
      return 'none' as const;
    }
  }

  /** The same rule `assertConcessionApprover` applies when the agreement is activated; an identity failure reads as no. */
  private async isConcessionApprover(schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    try {
      const roles = await this.identityClient.getSchoolRoles(context.userId, schoolId, context);
      return roles.some((role) => CONCESSION_APPROVER_ROLES.has(role));
    } catch (err) {
      this.logger.warn(`approvals: school roles unavailable, agreements shown as not approvable: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
