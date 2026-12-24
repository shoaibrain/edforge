import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Type, mixin } from '@nestjs/common';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';

/**
 * #2362: Accountant and TenantAdmin record a decision; the Principal also
 * reads them. The VicePrincipal never sees them, even though FinanceStaffGuard
 * admits a VicePrincipal to other finance reads. Decided on every role the
 * user holds at the school, so a VicePrincipal who is also the Accountant is
 * let in as the Accountant. Runs after FinanceStaffGuard.
 */
export function BilledTwiceRoleGuard(mode: 'read' | 'write'): Type<CanActivate> {
  const allowed = mode === 'write' ? ['Accountant'] : ['Principal', 'Accountant'];

  @Injectable()
  class Guard implements CanActivate {
    constructor(private readonly identityClient: IdentityClientService) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
      const request = context.switchToHttp().getRequest();
      const user = request.user;
      if (user?.globalRole === 'TenantAdmin') return true;
      const schoolId = request.params?.schoolId;
      if (user && typeof schoolId === 'string' && schoolId) {
        const roles = await this.identityClient.getSchoolRoles(user.userId, schoolId, {
          tenantId: user.tenantId,
          userId: user.userId,
          email: user.email || '',
          role: user.globalRole,
          jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
        });
        const role = allowed.find((r) => roles.includes(r));
        if (role) {
          request.financeSchoolRole = role;
          return true;
        }
      }
      throw new ForbiddenException({
        code: FinanceErrors.BILLED_TWICE_ROLE_REQUIRED,
        message: mode === 'write'
          ? 'Only the Accountant or an administrator records what was decided about a bill charged twice'
          : 'This needs the Principal, the Accountant or an administrator at this school',
      });
    }
  }
  return mixin(Guard);
}

export const BilledTwiceReadGuard = BilledTwiceRoleGuard('read');
export const BilledTwiceWriteGuard = BilledTwiceRoleGuard('write');
