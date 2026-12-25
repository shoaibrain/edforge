import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { StaffReadScopeService } from '../services/staff-read-scope.service';

/**
 * Giving a staff sign-in: the tenant admin, or a principal. Which person a
 * principal may give one to is the school's answer, checked in StaffAccountService.
 */
@Injectable()
export class SignInGiverGuard implements CanActivate {
  constructor(private readonly scope: StaffReadScopeService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;
    if (user?.userId && user?.tenantId) {
      const schools = await this.scope.principalSchools({
        userId: user.userId,
        tenantId: user.tenantId,
        email: user.email,
        globalRole: user.globalRole,
        jwtToken: (req.headers?.authorization || '').replace(/^Bearer\s+/i, ''),
      });
      if (schools.size > 0) return true;
    }
    throw new ForbiddenException('Requires one of: TenantAdmin');
  }
}
