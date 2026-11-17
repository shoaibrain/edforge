import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../services/dynamodb-client.service';
import { StaffReadScopeService } from '../services/staff-read-scope.service';
import { StaffKeyBuilder, type Staff } from '../entities/staff.entity';
import { RequestContext } from '../entities/base.entity';

/**
 * CORE-2.B07 (POL-03 recommended default) for
 * a staff member's HR sub-resources — leave, credentials, trainings,
 * employment history. They have no directory projection, so a caller who may
 * not read the full record (TenantAdmin, self, or a Principal/VicePrincipal at
 * one of the person's schools) is refused. Runs after StaffReadGuard. On the
 * tenant-wide expiring-credentials list (no :staffId), only TenantAdmin and
 * school leaders pass.
 */
@Injectable()
export class StaffRecordScopeGuard implements CanActivate {
  private readonly logger = new Logger(StaffRecordScopeGuard.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly scope: StaffReadScopeService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (user?.globalRole === 'TenantAdmin') return true;

    const ctx: RequestContext = {
      userId: user.userId,
      tenantId: user.tenantId,
      email: user.email,
      globalRole: user.globalRole,
      jwtToken: (req.headers?.authorization || '').replace(/^Bearer\s+/i, ''),
    };
    const leadSchools = await this.scope.leadSchools(ctx);
    const staffId: string | undefined = req.params?.staffId;
    let allowed: boolean;
    if (staffId) {
      const client = await this.dynamoDBClient.getClient(ctx.tenantId, ctx.jwtToken);
      const staff = await this.dynamoDBClient.getItem<Staff>(client, ctx.tenantId, StaffKeyBuilder.staff(staffId));
      // An unknown staff id is the handler's 404 to give, not a scope question.
      allowed = !staff || StaffReadScopeService.fullAccess(staff, ctx, leadSchools);
    } else {
      allowed = leadSchools.size > 0;
    }
    if (allowed) return true;

    this.logger.warn(`staff record scope: refused ${staffId ? 'staff-subresource' : 'expiring-credentials'} userId=${ctx.userId} staffId=${staffId ?? '-'}`);
    throw new ForbiddenException({ code: 'STAFF_RECORD_RESTRICTED', message: "This staff member's HR records are not visible to you" });
  }
}
