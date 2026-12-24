import { Injectable } from '@nestjs/common';
import type { StaffDirectoryItemDto, StaffResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from './dynamodb-client.service';
import { RoleAssignment, effectiveSchoolRoles } from '../entities/role-assignment.entity';
import { RequestContext } from '../entities/base.entity';
import { staffDtoToDirectoryItem } from '../../staff/staff.service';

/**
 * CORE-2.B05 (SEC-13, POL-03 recommended default). StaffReadGuard already limits staff reads to staff-type roles;
 * this decides how much of each record the caller sees. The full record goes
 * to TenantAdmin, to the person themself, and to a Principal or VicePrincipal
 * at one of the person's schools; every other staff caller gets the directory
 * projection.
 */
export type StaffVisibilityFields = Pick<StaffResponseDto, 'userId' | 'email' | 'primarySchoolId' | 'schoolAssignments'>;

@Injectable()
export class StaffReadScopeService {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async view(records: StaffResponseDto[], context: RequestContext): Promise<Array<StaffResponseDto | StaffDirectoryItemDto>> {
    if (context.globalRole === 'TenantAdmin' || records.length === 0) return records;

    const [leadSchools, visible] = await Promise.all([this.leadSchools(context), this.visibility(context)]);
    return records.filter((r) => !visible || visible(r))
      .map((r) => (StaffReadScopeService.fullAccess(r, context, leadSchools) ? r : staffDtoToDirectoryItem(r)));
  }

  /** Who the caller may see at all: themself, and staff sharing a current school with them. None for TenantAdmin (everyone). */
  async visibility(context: RequestContext): Promise<((record: StaffVisibilityFields) => boolean) | undefined> {
    if (context.globalRole === 'TenantAdmin') return undefined;
    const staffSchools = await this.staffSchools(context);
    return (r) => StaffReadScopeService.isSelf(r, context) || StaffReadScopeService.schoolsOf(r).some((s) => staffSchools.has(s));
  }

  /** Self (by user id or own email), or a Principal/VicePrincipal at one of the person's schools. */
  static fullAccess(
    record: Pick<StaffResponseDto, 'userId' | 'email' | 'primarySchoolId' | 'schoolAssignments'>,
    context: RequestContext,
    leadSchools: Set<string>,
  ): boolean {
    return StaffReadScopeService.isSelf(record, context) || StaffReadScopeService.schoolsOf(record).some((s) => leadSchools.has(s));
  }

  static isSelf(record: Pick<StaffResponseDto, 'userId' | 'email'>, context: RequestContext): boolean {
    if (record.userId && record.userId === context.userId) return true;
    return !!(context.email && record.email && record.email.toLowerCase() === context.email.toLowerCase());
  }

  static schoolsOf(record: Pick<StaffResponseDto, 'primarySchoolId' | 'schoolAssignments'>): string[] {
    return [record.primarySchoolId, ...(record.schoolAssignments ?? []).filter((a) => !a.endDate).map((a) => a.schoolId)];
  }

  /** Schools where the caller holds an active, unexpired role other than Parent or Student (R4B-9 leave counts). */
  async staffSchools(context: RequestContext): Promise<Set<string>> {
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
        .filter((r) => effectiveSchoolRoles(r).some((x) => x !== 'Parent' && x !== 'Student'))
        .map((r) => r.schoolId),
    );
  }

  /** #2038 — schools where the caller holds an active, unexpired Principal role (staff and leave writes). */
  async principalSchools(context: RequestContext): Promise<Set<string>> {
    return this.schoolsWith(context, (x) => x === 'Principal');
  }

  /** Schools where the caller holds an active, unexpired Principal or VicePrincipal role. */
  async leadSchools(context: RequestContext): Promise<Set<string>> {
    return this.schoolsWith(context, (x) => x === 'Principal' || x === 'VicePrincipal');
  }

  /** Schools where the caller holds any active, unexpired role, Parent and Student included. */
  async memberSchools(context: RequestContext): Promise<Set<string>> {
    return this.schoolsWith(context, () => true);
  }

  private async schoolsWith(context: RequestContext, match: (role: string) => boolean): Promise<Set<string>> {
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
        .filter((r) => effectiveSchoolRoles(r).some(match))
        .map((r) => r.schoolId),
    );
  }
}
