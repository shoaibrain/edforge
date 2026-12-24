import { CanActivate, ExecutionContext, Injectable, NotFoundException, Type, mixin } from '@nestjs/common';
import { normaliseAcademicFlagMode } from './academic-flags';
import { runtimeFlags } from './runtime-flags';

/**
 * #2401 — the school search is one switch, `acadSchoolSearch`, read by each
 * service that answers a part of it from its own runtime-flag parameter
 * (`/edforge/core-flags/identity`, `/academics`, `/finance`): a service may
 * read only its own. Off by default; `<flag>@tenant:<tenantId>` wins over the
 * global key, as for every `acad*` flag. Finance reads it through its own
 * `FinanceFlagGuard`, which has the same rules.
 */
export const SCHOOL_SEARCH_FLAG = 'acadSchoolSearch';

export type SchoolSearchService = 'identity' | 'academics';

/** Pass the tenant from the verified token, never a header. */
export async function schoolSearchOn(service: SchoolSearchService, tenantId: string): Promise<boolean> {
  const flags = await runtimeFlags().forService(service);
  if (tenantId) {
    const tenantKey = `${SCHOOL_SEARCH_FLAG}@tenant:${tenantId}`;
    const tenantValue = flags[tenantKey];
    if (typeof tenantValue === 'string' && tenantValue) return normaliseAcademicFlagMode(tenantKey, tenantValue) === 'enforce';
  }
  const value = flags[SCHOOL_SEARCH_FLAG];
  return normaliseAcademicFlagMode(SCHOOL_SEARCH_FLAG, typeof value === 'string' ? value : undefined) === 'enforce';
}

/**
 * The search route answers 404 `FEATURE_DISABLED` while the switch is off for
 * the caller's tenant, before any permission check. Runs after JwtAuthGuard,
 * which puts the verified tenant on `request.user`.
 */
export function SchoolSearchSwitchGuard(service: SchoolSearchService): Type<CanActivate> {
  @Injectable()
  class Guard implements CanActivate {
    async canActivate(context: ExecutionContext): Promise<boolean> {
      const tenantId = context.switchToHttp().getRequest().user?.tenantId;
      if (typeof tenantId === 'string' && tenantId && (await schoolSearchOn(service, tenantId))) return true;
      throw new NotFoundException({ code: 'FEATURE_DISABLED', message: 'Search is not turned on for this school', meta: { flag: SCHOOL_SEARCH_FLAG } });
    }
  }
  return mixin(Guard);
}
