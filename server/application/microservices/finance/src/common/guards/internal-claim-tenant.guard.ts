import { InternalClaimTenantGuard } from '@app/auth';

/** CORE-3.B10: the finance internal routes take the tenant from the verified JWT (flag internalClaimTenant). */
export const FinanceInternalClaimTenantGuard = InternalClaimTenantGuard('finance');
