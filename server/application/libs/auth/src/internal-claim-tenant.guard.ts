import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, mixin, Type } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/**
 * CORE-3.B10 (XM-06). The internal routes took the tenant from the
 * `x-tenant-id` header or the request body. The forwarded Cognito JWT is
 * verified (the same passport strategy as JwtAuthGuard) and its tenant is the
 * tenant: a missing or unverifiable token, or a header or body tenant that
 * disagrees, is refused, and the header is overwritten with the verified
 * tenant for the handler. Runs after InternalApiKeyGuard.
 */
export function InternalClaimTenantGuard(service: string): Type<CanActivate> {
  @Injectable()
  class MixinInternalClaimTenantGuard implements CanActivate {
    private readonly logger = new Logger(`InternalClaimTenantGuard(${service})`);
    private readonly jwt = new (AuthGuard('jwt'))();

    async canActivate(context: ExecutionContext): Promise<boolean> {
      const req = context.switchToHttp().getRequest();
      let claimTenant: string | undefined;
      try {
        await this.jwt.canActivate(context);
        claimTenant = req.user?.tenantId;
      } catch {
        claimTenant = undefined;
      }
      const stated: string | undefined = req.headers?.['x-tenant-id'] || req.body?.tenantId;
      const reason = !claimTenant ? 'no-verified-token' : stated && stated !== claimTenant ? 'tenant-mismatch' : undefined;
      if (!reason) {
        req.headers['x-tenant-id'] = claimTenant;
        if (req.body && typeof req.body === 'object' && 'tenantId' in req.body) req.body.tenantId = claimTenant;
        return true;
      }

      this.logger.warn(`internal route refused: ${req.method} ${req.path} reason=${reason}`);
      throw new ForbiddenException({ code: 'INTERNAL_TENANT_MISMATCH', message: 'The tenant must come from a verified token' });
    }
  }
  return mixin(MixinInternalClaimTenantGuard);
}
