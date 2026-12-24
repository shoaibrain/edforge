/**
 * BillingAgreementsFlagGuard — EPIC-FB feature flag (FB-0.4 / FB-2.6)
 *
 * When `BILLING_AGREEMENTS_ENABLED === 'false'` (every tenant) or the
 * `finAgreements` key is `off` for the caller's tenant, every agreements route
 * throws NotFoundException — the flag-off contract is "the routes don't
 * exist" (404), not 403, so flag state is not probeable. Any other value
 * (including unset) leaves the routes live. Mirrors academics'
 * FamilyGroupsFlagGuard.
 *
 * Read at request time (not module init) so tests can flip
 * `process.env.BILLING_AGREEMENTS_ENABLED` per case and ECS env-var
 * rollouts need no code change.
 */

import { Injectable, CanActivate, ExecutionContext, NotFoundException } from '@nestjs/common';
import { financeSwitchOn } from '../common/flags/finance-flags';

@Injectable()
export class BillingAgreementsFlagGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const tenantId = context.switchToHttp().getRequest().user?.tenantId;
    if (!(await financeSwitchOn('finAgreements', typeof tenantId === 'string' ? tenantId : ''))) {
      throw new NotFoundException('Cannot find resource');
    }
    return true;
  }
}
