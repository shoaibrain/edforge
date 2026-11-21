import { ForbiddenException } from '@nestjs/common';
import type { RequestContext } from '../entities/base.entity';
import type { IdentityClientService } from '../services/identity-client.service';
import { FinanceErrors } from '../errors/finance-errors';

/**
 * Concessions policy (owner, 2026-11-13): anything that lowers what a family
 * owes without money changing hands needs a Principal at the school or a
 * TenantAdmin, whatever the amount.
 */
export const CONCESSION_APPROVER_ROLES: ReadonlySet<string> = new Set(['Principal']);

export type ConcessionAction =
  | 'write_off'
  | 'cancel_overdue'
  | 'charge_adjustment'
  | 'price_reduced_refund'
  | 'credit_note_create'
  | 'reversal_on_written_off'
  | 'opening_balance_reduction'
  | 'agreement_activate'
  | 'counter_discount';

/**
 * AG-D6 (ADR-AG-3) — activating a family agreement, and every financial
 * re-version of an active one, is TenantAdmin only. Deliberately stricter
 * than the Principal-or-TenantAdmin concession rule and open to revisiting:
 * the policy review's Principal-or-TenantAdmin option is the recorded
 * alternative.
 */
const TENANT_ADMIN_ONLY_ACTIONS: ReadonlySet<ConcessionAction> = new Set(['agreement_activate']);

export async function assertConcessionApprover(
  identity: Pick<IdentityClientService, 'getSchoolRoles'>,
  schoolId: string,
  context: RequestContext,
  action: ConcessionAction,
): Promise<void> {
  if (context.role === 'TenantAdmin') return;
  if (TENANT_ADMIN_ONLY_ACTIONS.has(action)) {
    throw new ForbiddenException({
      code: FinanceErrors.AGREEMENT_ACTIVATION_TENANT_ADMIN_ONLY,
      message: 'Only a tenant administrator can activate a family agreement or change its financial terms.',
      params: { action },
    });
  }
  const roles = await identity.getSchoolRoles(context.userId, schoolId, context);
  if (roles.some((role) => CONCESSION_APPROVER_ROLES.has(role))) return;
  throw new ForbiddenException({
    code: FinanceErrors.APPROVER_REQUIRED,
    message: 'Only a Principal or a tenant administrator can approve this concession.',
    params: { action },
  });
}
