import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../services/dynamodb-client.service';
import { StaffReadScopeService } from '../services/staff-read-scope.service';
import { StaffKeyBuilder, type Staff } from '../entities/staff.entity';
import { LeaveKeyBuilder, type Leave } from '../entities/leave.entity';
import type { RequestContext } from '../entities/base.entity';

export const STAFF_WRITE_NO_SELF = 'staffWriteNoSelf';
/** The caller may not take this action on their own staff record (deciding their own leave). */
export const StaffWriteNoSelf = () => SetMetadata(STAFF_WRITE_NO_SELF, true);

export const STAFF_WRITE_SELF = 'staffWriteSelf';
/**
 * #2374 — any staff member may take this action on their own staff record (the
 * one whose `userId` is theirs): asking for their own leave, and withdrawing it
 * while it is still pending. Only while `acadStaffSelfLeave` is on for the
 * tenant; off, the handler is open to the tenant admin and principal only.
 */
export const StaffWriteSelf = () => SetMetadata(STAFF_WRITE_SELF, true);

/**
 * Set on the request when the guard let the caller through only as the staff
 * member themselves, so the handler can hold the write to what the guard read
 * (a withdraw stays conditional on the leave still being pending).
 */
export const STAFF_SELF_WRITE_REQ = 'staffSelfWrite';

export const STAFF_RECORD_WRITE = 'staffRecordWrite';
/** The handler creates or edits a staff record (not a leave), so leadership records stay with TenantAdmin. */
export const StaffRecordWrite = () => SetMetadata(STAFF_RECORD_WRITE, true);

/** Staff roles only TenantAdmin may give, or edit the record of (owner may loosen; 2026-12-17 default). */
const LEADERSHIP_ROLES = new Set(['principal', 'vice_principal']);

/**
 * #2038 (owner decision 2026-12-16) — adding and editing staff, and recording
 * and deciding leave, are open to TenantAdmin and to a Principal at the
 * school concerned. The school is the path's `:schoolId`, else the leave's
 * school when a `:leaveId` is named, else the staff member's primary school,
 * else the body's `primarySchoolId` (a new staff member). A Vice Principal,
 * or a Principal of another school, is refused. Linking a login (`userId` in
 * the body) stays with TenantAdmin, and a Principal never decides their own
 * leave. Status changes, archive and logins keep `RequireGlobalRole`. A
 * Principal does not create or edit a principal or vice principal record,
 * nor give that role: those stay with TenantAdmin. A handler marked
 * `StaffWriteSelf` is also open to the staff member themselves while
 * `acadStaffSelfLeave` is on (#2374).
 */
@Injectable()
export class StaffWriteScopeGuard implements CanActivate {
  private readonly logger = new Logger(StaffWriteScopeGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly scope: StaffReadScopeService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;
    if (!user?.userId || !user?.tenantId) throw this.refuse('STAFF_WRITE_FORBIDDEN', 'Only the tenant admin or the school principal can do this');

    const ctx: RequestContext = {
      userId: user.userId,
      tenantId: user.tenantId,
      email: user.email,
      globalRole: user.globalRole,
      jwtToken: (req.headers?.authorization || '').replace(/^Bearer\s+/i, ''),
    };
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.userId !== undefined) throw this.refuse('STAFF_LOGIN_ADMIN_ONLY', 'Only the tenant admin links a login to a staff member');
    const recordWrite = this.reflector.get<boolean>(STAFF_RECORD_WRITE, context.getHandler()) === true;
    if (recordWrite && typeof body.role === 'string' && LEADERSHIP_ROLES.has(body.role)) {
      throw this.refuse('STAFF_LEADERSHIP_ADMIN_ONLY', 'Only the tenant admin adds or edits principals and vice principals');
    }

    const params = (req.params ?? {}) as Record<string, string | undefined>;
    const selfAllowed = this.reflector.get<boolean>(STAFF_WRITE_SELF, context.getHandler()) === true
      && !!params.staffId
      && (await academicFlagOn('acadStaffSelfLeave', ctx.tenantId));
    const principalAt = await this.scope.principalSchools(ctx);
    if (principalAt.size === 0 && !selfAllowed) throw this.refuse('STAFF_WRITE_FORBIDDEN', 'Only the tenant admin or the school principal can do this');

    let school: string | undefined = params.schoolId;
    let self: { leave?: Leave } | undefined;
    if (!school && params.staffId) {
      const client = await this.dynamoDBClient.getClient(ctx.tenantId, ctx.jwtToken);
      const staff = await this.dynamoDBClient.getItem<Staff>(client, ctx.tenantId, StaffKeyBuilder.staff(params.staffId));
      // An unknown staff id is the handler's 404 to give, but only to someone who leads a school.
      if (!staff) {
        if (principalAt.size > 0) return true;
        throw this.refuse('STAFF_WRITE_FORBIDDEN', 'Only the tenant admin or the school principal can do this');
      }
      if (this.reflector.get<boolean>(STAFF_WRITE_NO_SELF, context.getHandler()) && staff.userId === ctx.userId) {
        throw this.refuse('LEAVE_SELF_DECISION', 'Your own leave is decided by someone else');
      }
      if (recordWrite && LEADERSHIP_ROLES.has(staff.role)) {
        throw this.refuse('STAFF_LEADERSHIP_ADMIN_ONLY', 'Only the tenant admin adds or edits principals and vice principals');
      }
      school = staff.primarySchoolId;
      let leave: Leave | undefined;
      if (params.leaveId) {
        leave = await this.dynamoDBClient.getItem<Leave>(client, ctx.tenantId, LeaveKeyBuilder.leave(params.staffId, params.leaveId));
        if (leave?.schoolId) school = leave.schoolId;
      }
      if (selfAllowed && staff.userId === ctx.userId) self = { leave };
    }
    if (!school && typeof body.primarySchoolId === 'string') school = body.primarySchoolId;

    if (school && principalAt.has(school)) return true;
    if (self) {
      // A missing leave is the handler's 404; a decided one is withdrawn by the principal.
      if (!params.leaveId || !self.leave || self.leave.status === 'pending') {
        req[STAFF_SELF_WRITE_REQ] = true;
        return true;
      }
      throw this.refuse('LEAVE_SELF_DECIDED', 'Leave that has been decided can be cancelled only by the principal');
    }
    this.logger.warn(`staff write scope: refused userId=${ctx.userId} staffId=${params.staffId ?? '-'} school=${school ?? '-'}`);
    throw this.refuse('STAFF_WRITE_FORBIDDEN', 'You can change staff and leave only at a school where you are the principal');
  }

  private refuse(code: string, message: string): ForbiddenException {
    return new ForbiddenException({ code, message });
  }
}
