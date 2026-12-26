/**
 * #1947 — wardens: staff assigned to a residence (`wardenStaffIds` on the
 * residence row) keep that residence without a school-administration role.
 * A warden sees the residence, its rooms and boarders, takes its roll call and
 * records leave exits and returns for its boarders. With `acadWardenDecides` on
 * they also decide its passes and give its beds; everything else stays with
 * the administration. Staged behind `acadWardens`: off, nobody is a warden.
 */
import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { ResidenceWardenAuthority } from '../common/decorators/residence-warden-access.decorator';
import type { RequestContext } from '../common/entities/base.entity';
import { requestedRoleContext } from '../common/role-context';

/** Roles that can hold a warden assignment: staff of the school, never a parent or student. */
const WARDEN_ROLES = new Set(['Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff']);

interface WardenedResidence {
  residenceId: string;
  isActive: boolean;
  wardenStaffIds?: string[];
}

@Injectable()
export class ResidentialWardensService implements ResidenceWardenAuthority {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
  ) {}

  async grants(context: RequestContext, schoolId: string): Promise<boolean> {
    return (await this.wardenOf(context, schoolId)).size > 0;
  }

  async refuseArchived(context: RequestContext, schoolId: string): Promise<void> {
    const result = await this.identity.checkPermission(context.userId, 'students', 'edit', schoolId, context);
    if (result.reason === 'SCHOOL_ARCHIVED') {
      throw new ConflictException({ code: 'SCHOOL_ARCHIVED', message: 'This school is archived and read-only. A TenantAdmin can unarchive it.' });
    }
  }

  /** The open residences at the school the caller keeps as a warden (empty when the flag is off or they keep none). */
  async wardenOf(context: RequestContext, schoolId: string): Promise<Set<string>> {
    if (!(await academicFlagOn('acadWardens', context.tenantId))) return new Set();
    const acting = requestedRoleContext();
    if (acting === 'Parent' || acting === 'Student') return new Set();
    const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const held = await this.identity.getUserRole(context.userId, schoolId, httpContext, context.email, context.emailVerified);
    if (!held || !(held.roles ?? [held.role]).some((r) => WARDEN_ROLES.has(r))) return new Set();
    const staffId = held.staffId ?? (await this.identity.getOwnStaffId(context.userId, context)).staffId;
    if (!staffId) return new Set();
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const residences = await queryEveryPage<WardenedResidence>(async (startKey, limit) => {
      const page = await this.dynamoDb.query<WardenedResidence>(client, context.tenantId, `RESIDENCE#${schoolId}#`, undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    return new Set(residences.filter((r) => r.isActive && r.wardenStaffIds?.includes(staffId)).map((r) => r.residenceId));
  }

  /** Every id names a staff member working at the school; identity failing is a 503, never a silent yes. */
  async checkStaff(schoolId: string, staffIds: string[], context: RequestContext): Promise<void> {
    const found = await Promise.all(staffIds.map((id) => this.identity.getStaffIfExists(id, context).catch(() => {
      throw new ServiceUnavailableException({ code: 'STAFF_LOOKUP_UNAVAILABLE', message: 'Staff records could not be read; try again' });
    })));
    const strangers = staffIds.filter((_, i) => {
      const s = found[i];
      return !s || (s.primarySchoolId !== schoolId && !s.schoolAssignments?.some((a) => a.schoolId === schoolId));
    });
    if (strangers.length) {
      throw new BadRequestException({ code: 'WARDEN_NOT_STAFF', message: 'Wardens must be staff at this school', meta: { staffIds: strangers } });
    }
  }
}
