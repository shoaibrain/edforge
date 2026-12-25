import { CanActivate, ConflictException, ExecutionContext, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { SCHOOL_ARCHIVED } from '../common/guards/permission.guard';

/**
 * #2366 — who may start a several-bill online payment at the school in the
 * URL. Being a child's guardian is what entitles, whatever role the caller
 * also holds, so no role or permission is asked for: the handler admits only
 * bills of the caller's own linked children. This guard refuses a student who
 * is not also a parent, and makes the school checks a permission guard would.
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
      if (roles.includes('Student') && !roles.includes('Parent')) {
        throw new ForbiddenException({
          code: FinanceErrors.FINANCE_FAMILY_PAYER_REQUIRED,
          message: 'Only a parent can pay these bills online',
        });
      }
    }

    const school = await this.identityClient.probeSchool(schoolId, identity);
    if (!school.exists) throw new NotFoundException(`School ${schoolId} not found`);
    if (school.archived) {
      throw new ConflictException({
        code: SCHOOL_ARCHIVED,
        errorCode: SCHOOL_ARCHIVED,
        message: 'This school is archived and read-only. A TenantAdmin can unarchive it.',
      });
    }
    return true;
  }
}
