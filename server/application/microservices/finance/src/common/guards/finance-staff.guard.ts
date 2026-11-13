import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { IdentityClientService } from '../services/identity-client.service';
import { FinanceErrors } from '../errors/finance-errors';

/**
 * Finance staff only: TenantAdmin, or a user holding a finance-staff role
 * (common/auth/finance-access.ts) at the school in the URL (`:schoolId`, else
 * `?schoolId=`). Every other user is refused, including one with no role at
 * that school.
 *
 * Decides on all of the user's roles at the school, not the primary one: a
 * Teacher who is also a Parent is not finance staff, although the Parent
 * role lends them billing permissions (FIN-1.0). Runs after PermissionGuard:
 * `@UseGuards(PermissionGuard, FinanceStaffGuard)`.
 */
@Injectable()
export class FinanceStaffGuard implements CanActivate {
  constructor(private readonly identityClient: IdentityClientService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user) throw new ForbiddenException('Authentication required');
    if (user.globalRole === 'TenantAdmin') {
      request.financeSchoolRole = 'TenantAdmin';
      return true;
    }

    const schoolId = request.params?.schoolId ?? request.query?.schoolId;
    if (typeof schoolId === 'string' && schoolId.length > 0) {
      const staffRole = await this.identityClient.getFinanceStaffRole(schoolId, {
        tenantId: user.tenantId,
        userId: user.userId,
        email: user.email || '',
        role: user.globalRole,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      });
      if (staffRole) {
        // buildRequestContext carries it onto audit rows as actorSchoolRole.
        request.financeSchoolRole = staffRole;
        return true;
      }
    }

    throw new ForbiddenException({
      code: FinanceErrors.FINANCE_STAFF_REQUIRED,
      message: 'This needs a finance staff role (Principal, Vice Principal or Accountant) at this school',
    });
  }
}
