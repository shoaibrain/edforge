import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { flag, flaggedRefusal } from '@app/common-utils';
import { IdentityClientService } from '../common/services/identity-client.service';

export const EXPORT_STAFF_ONLY_METRIC = 'EnrollmentExportRefusal';

/**
 * Flag `exportStaffOnly` (academics, CORE-1.B04, XM-03). The roster export
 * keeps `enrollment:view` on its @RequirePermission, which every Parent and
 * Student holds; once the flag is on, the caller must also hold
 * `enrollment:export` (Principal via `enrollment:*`, VicePrincipal by default,
 * TenantAdmin by bypass).
 */
@Injectable()
export class EnrollmentExportGuard implements CanActivate {
  private readonly logger = new Logger(EnrollmentExportGuard.name);

  constructor(private readonly identityClient: IdentityClientService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const mode = await flag('academics', 'exportStaffOnly');
    if (mode === 'off') return true;

    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;

    const schoolId: string = req.params?.schoolId;
    const result = await this.identityClient.checkPermission(user.userId, 'enrollment', 'export', schoolId, {
      tenantId: user.tenantId,
      userId: user.userId,
      jwtToken: req.headers?.authorization?.replace('Bearer ', '') || '',
      userRole: user.globalRole,
    });
    if (result.allowed) return true;

    const refuse = flaggedRefusal(mode, EXPORT_STAFF_ONLY_METRIC, {});
    this.logger.warn(`exportStaffOnly=${mode}: ${refuse ? 'refused' : 'would refuse'} userId=${user.userId} schoolId=${schoolId}`);
    if (refuse) {
      throw new ForbiddenException({ code: 'ENROLLMENT_EXPORT_FORBIDDEN', message: 'Permission denied: enrollment:export' });
    }
    return true;
  }
}
