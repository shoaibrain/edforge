import { CanActivate, ConflictException, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { classifyFinanceAccess } from '../common/auth/finance-access';
import { SCHOOL_ARCHIVED } from '../common/guards/permission.guard';

/**
 * #2366 — the family pays: a parent at the school in the URL who holds no
 * finance staff role there, or TenantAdmin. The handler still checks that each
 * bill's student is the caller's child. Runs after PermissionGuard, which
 * only asks for billing:view (parents hold no billing write, FIN-1.9), so the
 * archived-school refusal a write would get is made here.
 */
@Injectable()
export class FamilyPayerGuard implements CanActivate {
  constructor(private readonly identityClient: IdentityClientService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user) throw new ForbiddenException('Authentication required');

    const schoolId: string = request.params?.schoolId;
    const identity = {
      tenantId: user.tenantId,
      userId: user.userId,
      email: user.email || '',
      role: user.globalRole,
      jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
    };

    if (user.globalRole !== 'TenantAdmin') {
      const roles = await this.identityClient.getSchoolRoles(user.userId, schoolId, identity);
      if (classifyFinanceAccess(roles) !== 'family' || !roles.includes('Parent')) {
        throw new ForbiddenException({
          code: FinanceErrors.FINANCE_FAMILY_PAYER_REQUIRED,
          message: 'Only a parent can pay these bills online',
        });
      }
    }

    if ((await this.identityClient.probeSchool(schoolId, identity)).archived) {
      throw new ConflictException({
        code: SCHOOL_ARCHIVED,
        errorCode: SCHOOL_ARCHIVED,
        message: 'This school is archived and read-only. A TenantAdmin can unarchive it.',
      });
    }
    return true;
  }
}
