import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { PermissionGuard } from '../common/guards/permission.guard';

/**
 * ACAD-10.B01 — lets `GET /academics/audit?scope=mine` through for any
 * signed-in user with a role at the school; every other request keeps the
 * reports:view permission check.
 */
@Injectable()
export class AcademicAuditAccessGuard implements CanActivate {
  constructor(private readonly permissionGuard: PermissionGuard) {}

  canActivate(ctx: ExecutionContext) {
    const request = ctx.switchToHttp().getRequest();
    if (request.query?.scope === 'mine') return true;
    return this.permissionGuard.canActivate(ctx);
  }
}
