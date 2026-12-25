import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';

const EDITOR_ROLES: readonly string[] = ['Principal', 'Accountant'];

/**
 * #2358 — TenantAdmin, or a Principal or Accountant at the school in the URL.
 * A Vice Principal reads the setting but never changes it. Runs after
 * PermissionGuard and FinanceStaffGuard.
 */
@Injectable()
export class CounterMethodsEditorGuard implements CanActivate {
  constructor(private readonly identityClient: IdentityClientService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user) throw new ForbiddenException('Authentication required');
    if (user.globalRole === 'TenantAdmin') return true;

    const schoolId = request.params?.schoolId;
    if (typeof schoolId === 'string' && schoolId.length > 0) {
      const roles = await this.identityClient.getSchoolRoles(user.userId, schoolId, {
        tenantId: user.tenantId,
        userId: user.userId,
        email: user.email || '',
        role: user.globalRole,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      });
      if (roles.some((role) => EDITOR_ROLES.includes(role))) return true;
    }

    throw new ForbiddenException({
      code: FinanceErrors.FINANCE_SETTINGS_EDITOR_REQUIRED,
      message: 'Only an admin, the principal or an accountant can change the ways of paying',
    });
  }
}
