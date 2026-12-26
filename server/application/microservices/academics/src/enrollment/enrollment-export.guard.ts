import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { IdentityClientService } from '../common/services/identity-client.service';
import { asked } from '@app/common-utils';

/**
 * CORE-1.B04 (XM-03). The roster export keeps `enrollment:view` on its
 * @RequirePermission, which every Parent and Student holds; the caller must also hold
 * `enrollment:export` (Principal via `enrollment:*`, VicePrincipal by default,
 * TenantAdmin by bypass).
 */
@Injectable()
export class EnrollmentExportGuard implements CanActivate {
  private readonly logger = new Logger(EnrollmentExportGuard.name);

  constructor(private readonly identityClient: IdentityClientService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;

    const schoolId: string = req.params?.schoolId;
    const result = asked(await this.identityClient.checkPermission(user.userId, 'enrollment', 'export', schoolId, {
      tenantId: user.tenantId,
      userId: user.userId,
      jwtToken: req.headers?.authorization?.replace('Bearer ', '') || '',
      userRole: user.globalRole,
    }));
    if (result.allowed) return true;

    this.logger.warn(`enrollment export: refused userId=${user.userId} schoolId=${schoolId}`);
    throw new ForbiddenException({ code: 'ENROLLMENT_EXPORT_FORBIDDEN', message: 'Permission denied: enrollment:export' });
  }
}
