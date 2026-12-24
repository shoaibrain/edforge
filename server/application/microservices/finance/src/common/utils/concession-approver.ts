import { ForbiddenException } from '@nestjs/common';
import type { RequestContext } from '../entities/base.entity';
import type { IdentityClientService } from '../services/identity-client.service';
import { FinanceErrors } from '../errors/finance-errors';
import { moneyRulesOn } from './money-approval';

/**
 * Concessions policy (owner, 2026-11-13): anything that lowers what a family
 * owes without money changing hands needs a Principal at the school or a
 * TenantAdmin, whatever the amount. While `finMoneyApprovals` is on (#2357) a
 * TenantAdmin acting alone is recorded as `noSecondPerson`.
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

export async function assertConcessionApprover(
  identity: Pick<IdentityClientService, 'getSchoolRoles'>,
  schoolId: string,
  context: RequestContext,
  action: ConcessionAction,
): Promise<void> {
  if (context.role === 'TenantAdmin') {
    if (!context.moneyRequestId && (await moneyRulesOn(context))) context.noSecondPerson = true;
    return;
  }
  const roles = await identity.getSchoolRoles(context.userId, schoolId, context);
  if (roles.some((role) => CONCESSION_APPROVER_ROLES.has(role))) return;
  throw new ForbiddenException({
    code: FinanceErrors.APPROVER_REQUIRED,
    message: 'Only the principal at this school can approve this concession.',
    params: { action },
  });
}
