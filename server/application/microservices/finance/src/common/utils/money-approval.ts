import { ForbiddenException } from '@nestjs/common';
import type { RequestContext } from '../entities/base.entity';
import type { IdentityClientService } from '../services/identity-client.service';
import { FinanceErrors } from '../errors/finance-errors';
import { financeFlagOn } from '../flags/finance-flags';

/**
 * #2357 — owner rule (17 Dec): only the school's principal approves anything
 * that lowers what a family owes or reverses a payment. The admin and the
 * accountant ask; a vice principal has no money job at all (ruling R-9). Applies
 * while `finMoneyApprovals` is on for the tenant; off keeps today's rules.
 *
 * Decided on the roles held at the school, so a TenantAdmin approves only if
 * they also hold Principal there.
 */
export type MoneyKind = 'refund' | 'credit_note' | 'invoice_void' | 'payment_void' | 'instalment_plan' | 'cheque_bounce' | 'discount_rule' | 'discount_rule_change';

export type MoneyStanding = 'principal' | 'asker' | 'none';

export const moneyRulesOn = (context: Pick<RequestContext, 'tenantId'>): Promise<boolean> =>
  financeFlagOn('finMoneyApprovals', context.tenantId);

const MONEY_REQUESTS_ROUTE = 'money-requests';
const askRoute = (kind: MoneyKind): string => (kind === 'refund' ? 'refunds' : MONEY_REQUESTS_ROUTE);

export async function moneyStanding(
  identity: Pick<IdentityClientService, 'getSchoolRoles'>,
  schoolId: string,
  context: RequestContext,
): Promise<MoneyStanding> {
  const roles = await identity.getSchoolRoles(context.userId, schoolId, context);
  if (roles.includes('Principal')) return 'principal';
  if (context.role === 'TenantAdmin' || roles.includes('Accountant')) return 'asker';
  return 'none';
}

const notAllowed = (kind: MoneyKind) =>
  new ForbiddenException({
    code: FinanceErrors.MONEY_ACTION_NOT_ALLOWED,
    message: 'Your role at this school cannot ask for or make this change.',
    params: { kind },
  });

/** The caller makes the change now: only a Principal. Anyone who may ask is told to ask. */
export function assertActsDirectly(standing: MoneyStanding, kind: MoneyKind): void {
  if (standing === 'principal') return;
  if (standing === 'asker') {
    throw new ForbiddenException({
      code: FinanceErrors.MONEY_APPROVAL_REQUIRED,
      message: "This change needs the principal's approval. Send it as a request.",
      params: { kind, ask: askRoute(kind) },
    });
  }
  throw notAllowed(kind);
}

/** The caller may send a request of this kind. */
export function assertMayAsk(standing: MoneyStanding, kind: MoneyKind): void {
  if (standing === 'principal' || standing === 'asker') return;
  throw notAllowed(kind);
}

/** The caller approves or declines a request: a Principal, and never their own for approve. */
export function assertMayDecide(standing: MoneyStanding, kind: MoneyKind, requestedBy: string, context: RequestContext, decision: 'approve' | 'decline'): void {
  if (standing !== 'principal') {
    throw new ForbiddenException({
      code: FinanceErrors.APPROVER_REQUIRED,
      message: 'Only the principal at this school approves or declines this.',
      params: { action: kind },
    });
  }
  if (decision === 'approve' && requestedBy === context.userId) {
    throw new ForbiddenException({
      code: FinanceErrors.SELF_APPROVAL,
      message: 'You asked for this, so another principal must approve it.',
      params: { kind, conflict: 'requester' },
    });
  }
}

/**
 * The caller makes the change now: `assertActsDirectly` on their standing.
 * Someone who holds Principal and an asking role (Accountant, or TenantAdmin)
 * may, but unless they are carrying out someone else's request the context is
 * marked `noSecondPerson`, so every audit row of the change records that
 * nobody else saw it.
 */
export async function actDirectly(
  identity: Pick<IdentityClientService, 'getSchoolRoles'>,
  schoolId: string,
  context: RequestContext,
  kind: MoneyKind,
): Promise<void> {
  const roles = await identity.getSchoolRoles(context.userId, schoolId, context);
  assertActsDirectly(roles.includes('Principal') ? 'principal' : context.role === 'TenantAdmin' || roles.includes('Accountant') ? 'asker' : 'none', kind);
  if (!context.moneyRequestId && (context.role === 'TenantAdmin' || roles.includes('Accountant'))) context.noSecondPerson = true;
}
