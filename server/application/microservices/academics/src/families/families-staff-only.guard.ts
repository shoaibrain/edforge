import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { flag, lookupFailed, permissionCheckUnavailable } from '@app/common-utils';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { RequestContext } from '../common/entities';

/** Roles that may read a school's family groups (SEC-05, CORE-1.B03). */
const FAMILY_STAFF_ROLES = new Set(['Principal', 'VicePrincipal', 'Staff', 'Accountant']);
/** Roles that may read one student's family when the student is in their scope. */
const SCOPED_FAMILY_ROLES = new Set(['Teacher', 'Counselor', 'Nurse']);

/**
 * CORE-11.B04 (POL-04) — with `ownFamilyView` on, a Parent may read the
 * family of a child linked to them; the siblings listed are then only their
 * own linked children (the request carries `familySiblingsLinkedTo`).
 * Students still see none.
 */
export const OWN_FAMILY_SIBLINGS_KEY = 'familySiblingsLinkedTo';
/** The school role the request was allowed under, for what the answer may carry. */
export const FAMILY_READER_ROLE_KEY = 'familyReaderRole';

/**
 * CORE-1.B03 (SEC-05). Runs after PermissionGuard, so the
 * caller already holds `students:view` at the school; this narrows the family
 * routes to staff leaders, plus in-scope Teachers/Counselors/Nurses on
 * `GET /academics/students/:studentId/family`. Parent sees their own linked
 * child's family behind `ownFamilyView` (CORE-11.B04); Student is refused.
 */
@Injectable()
export class FamiliesStaffOnlyGuard implements CanActivate {
  private readonly logger = new Logger(FamiliesStaffOnlyGuard.name);

  constructor(
    private readonly identityClient: IdentityClientService,
    private readonly dataScope: DataScopeService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;

    const schoolId: string | undefined = req.params?.schoolId || req.query?.schoolId;
    const studentId: string | undefined = req.params?.studentId;
    const httpContext = {
      tenantId: user.tenantId,
      userId: user.userId,
      jwtToken: req.headers?.authorization?.replace('Bearer ', '') || '',
      userRole: user.globalRole,
    };
    let role: string | undefined;
    let allowed = false;
    let unanswered = false;
    try {
      role = schoolId
        ? (await this.identityClient.getUserRole(user.userId, schoolId, httpContext, user.email, user.emailVerified))?.role
        : undefined;
      allowed = !!role && FAMILY_STAFF_ROLES.has(role);
      if (!allowed && role && studentId && SCOPED_FAMILY_ROLES.has(role)) {
        const requestContext: RequestContext = {
          userId: user.userId,
          tenantId: user.tenantId,
          email: user.email,
          emailVerified: user.emailVerified,
          role: user.globalRole,
          jwtToken: httpContext.jwtToken,
        };
        const scope = await this.dataScope.resolveScope(user.userId, schoolId!, requestContext);
        allowed = this.dataScope.isStudentInScope(scope, studentId);
      }
      if (!allowed && role === 'Parent' && studentId && (await flag('academics', 'ownFamilyView')) === 'on') {
        const scope = await this.dataScope.resolveScope(user.userId, schoolId!, {
          userId: user.userId, tenantId: user.tenantId, email: user.email, emailVerified: user.emailVerified, role: user.globalRole, jwtToken: httpContext.jwtToken,
        } as RequestContext);
        allowed = this.dataScope.isStudentInScope(scope, studentId);
        if (allowed) req[OWN_FAMILY_SIBLINGS_KEY] = user.userId;
      }
    } catch (error) {
      unanswered = lookupFailed(error);
      this.logger.warn(`families: could not resolve the caller's role (${(error as Error).message}); refusing`);
    }
    if (allowed) {
      req[FAMILY_READER_ROLE_KEY] = role;
      return true;
    }

    if (unanswered) throw permissionCheckUnavailable();

    this.logger.warn(`families: refused role=${role ?? 'none'} userId=${user.userId} schoolId=${schoolId}`);
    throw new ForbiddenException({ code: 'FAMILIES_STAFF_ONLY', message: 'Family details are visible to school staff' });
  }
}
