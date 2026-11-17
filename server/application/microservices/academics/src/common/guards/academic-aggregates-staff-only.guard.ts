import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { flag, flaggedRefusal } from '@app/common-utils';
import { IdentityClientService } from '../services/identity-client.service';

const STAFF_ROLES = new Set(['Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse']);

export const ACADEMIC_AGGREGATES_METRIC = 'AcademicAggregatesRefusal';

/**
 * Flag `academicAggregatesStaffOnly` (academics; CORE-2.B09, SEC-17). School-wide
 * academic aggregates — the dashboard overview and the attendance overview,
 * trend and alerts — need a staff role at the school; Parent and Student read
 * their own child's or their own records, not school totals.
 */
@Injectable()
export class AcademicAggregatesStaffOnlyGuard implements CanActivate {
  private readonly logger = new Logger(AcademicAggregatesStaffOnlyGuard.name);

  constructor(private readonly identityClient: IdentityClientService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const mode = await flag('academics', 'academicAggregatesStaffOnly');
    if (mode === 'off') return true;

    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;

    const schoolId: string | undefined = req.query?.schoolId || req.params?.schoolId;
    let role: string | undefined;
    try {
      role = schoolId
        ? (await this.identityClient.getUserRole(user.userId, schoolId, {
            tenantId: user.tenantId,
            userId: user.userId,
            jwtToken: req.headers?.authorization?.replace('Bearer ', '') || '',
            userRole: user.globalRole,
          }, user.email, user.emailVerified))?.role
        : undefined;
    } catch (error) {
      this.logger.warn(`academicAggregatesStaffOnly=${mode}: could not resolve the caller's role (${(error as Error).message})`);
    }
    if (role && STAFF_ROLES.has(role)) return true;

    const refuse = flaggedRefusal(mode, ACADEMIC_AGGREGATES_METRIC, { Role: role ?? 'none' });
    this.logger.warn(`academicAggregatesStaffOnly=${mode}: ${refuse ? 'refused' : 'would refuse'} role=${role ?? 'none'} userId=${user.userId} schoolId=${schoolId}`);
    if (refuse) {
      throw new ForbiddenException({ code: 'ACADEMIC_AGGREGATES_STAFF_ONLY', message: 'School-wide figures are visible to school staff' });
    }
    return true;
  }
}
