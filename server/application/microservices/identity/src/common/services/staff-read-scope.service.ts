import { Injectable, Logger } from '@nestjs/common';
import { flag, flaggedRefusal } from '@app/common-utils';
import type { StaffDirectoryItemDto, StaffResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from './dynamodb-client.service';
import { RoleAssignment, effectiveSchoolRoles } from '../entities/role-assignment.entity';
import { RequestContext } from '../entities/base.entity';
import { staffDtoToDirectoryItem } from '../../staff/staff.service';

export const STAFF_RECORD_PROJECTED_METRIC = 'StaffRecordProjected';

/**
 * Flag `staffReadScope` (identity; CORE-2.B05, SEC-13, POL-03 recommended
 * default). StaffReadGuard already limits staff reads to staff-type roles;
 * this decides how much of each record the caller sees. The full record goes
 * to TenantAdmin, to the person themself, and to a Principal or VicePrincipal
 * at one of the person's schools; every other staff caller gets the directory
 * projection.
 */
@Injectable()
export class StaffReadScopeService {
  private readonly logger = new Logger(StaffReadScopeService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async view(records: StaffResponseDto[], context: RequestContext): Promise<Array<StaffResponseDto | StaffDirectoryItemDto>> {
    const mode = await flag('identity', 'staffReadScope');
    if (mode === 'off' || context.globalRole === 'TenantAdmin' || records.length === 0) return records;

    const leadSchools = await this.leadSchools(context);
    const restricted = records.filter((r) => !StaffReadScopeService.fullAccess(r, context, leadSchools));
    if (restricted.length === 0) return records;

    const project = flaggedRefusal(mode, STAFF_RECORD_PROJECTED_METRIC, { Leader: leadSchools.size > 0 ? 'yes' : 'no' });
    this.logger.warn(
      `staffReadScope=${mode}: ${project ? 'projected' : 'would project'} ${restricted.length} of ${records.length} staff record(s) for userId=${context.userId}`,
    );
    if (!project) return records;
    const restrictedIds = new Set(restricted.map((r) => r.staffId));
    return records.map((r) => (restrictedIds.has(r.staffId) ? staffDtoToDirectoryItem(r) : r));
  }

  /** Self (by user id or own email), or a Principal/VicePrincipal at one of the person's schools. */
  static fullAccess(
    record: Pick<StaffResponseDto, 'userId' | 'email' | 'primarySchoolId' | 'schoolAssignments'>,
    context: RequestContext,
    leadSchools: Set<string>,
  ): boolean {
    if (record.userId && record.userId === context.userId) return true;
    if (context.email && record.email && record.email.toLowerCase() === context.email.toLowerCase()) return true;
    const schools = [record.primarySchoolId, ...(record.schoolAssignments ?? []).filter((a) => !a.endDate).map((a) => a.schoolId)];
    return schools.some((s) => leadSchools.has(s));
  }

  /** Schools where the caller holds an active, unexpired Principal or VicePrincipal role. */
  async leadSchools(context: RequestContext): Promise<Set<string>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.query<RoleAssignment>(
      client,
      context.tenantId,
      `USER#${context.userId}#ROLE#`,
      'isActive = :isActive',
      { ':isActive': true },
    );
    const now = new Date();
    return new Set(
      result.items
        .filter((r) => !r.expiresAt || new Date(r.expiresAt) > now)
        .filter((r) => effectiveSchoolRoles(r).some((x) => x === 'Principal' || x === 'VicePrincipal'))
        .map((r) => r.schoolId),
    );
  }
}
