import { ConflictException } from '@nestjs/common';

/**
 * The tenant record is written while the tenant is set up. Without it, regional
 * settings would come from US defaults and archetype rules would not apply, so
 * the caller is stopped instead.
 */
export function tenantSetupIncomplete(): ConflictException {
  return new ConflictException({
    message: 'This account is still being set up. Contact EdForge support if this does not clear in a few minutes.',
    errorCode: 'TENANT_SETUP_INCOMPLETE',
  });
}
