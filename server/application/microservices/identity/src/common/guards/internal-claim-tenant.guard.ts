import { InternalClaimTenantGuard } from '@app/auth';

/** CORE-3.B10: the identity internal routes take the tenant from the verified JWT (flag internalClaimTenant). */
export const IdentityInternalClaimTenantGuard = InternalClaimTenantGuard('identity');
