import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

/** ACAD-10.B03 — repairs are run by a tenant administrator only. */
@Injectable()
export class TenantAdminOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest()?.user;
    if (user?.globalRole === 'TenantAdmin') return true;
    throw new ForbiddenException({ code: 'REPAIR_TENANT_ADMIN_ONLY', message: 'Repairs are run by a tenant administrator' });
  }
}
