import { InternalClaimTenantGuard } from '@app/auth';

/** CORE-3.B10: the academics internal routes take the tenant from the verified JWT (flag internalClaimTenant). */
export const AcademicsInternalClaimTenantGuard = InternalClaimTenantGuard('academics');
