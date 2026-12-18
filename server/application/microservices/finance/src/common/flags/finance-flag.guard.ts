import { CanActivate, ExecutionContext, Injectable, NotFoundException, Type, mixin } from '@nestjs/common';
import { FinanceErrors } from '../errors/finance-errors';
import { financeFlagOn, type FinanceFlag } from './finance-flags';

/**
 * A route behind a finance switch answers 404 with `FEATURE_DISABLED` while
 * the switch is off for the caller's tenant. Runs after JwtAuthGuard, which
 * sets the verified tenant on `request.user`.
 */
export function FinanceFlagGuard(key: FinanceFlag): Type<CanActivate> {
  @Injectable()
  class Guard implements CanActivate {
    async canActivate(context: ExecutionContext): Promise<boolean> {
      const tenantId = context.switchToHttp().getRequest().user?.tenantId;
      if (typeof tenantId === 'string' && tenantId && (await financeFlagOn(key, tenantId))) return true;
      throw new NotFoundException({ code: FinanceErrors.FEATURE_DISABLED, message: 'Cannot find resource', params: { flag: key } });
    }
  }
  return mixin(Guard);
}
