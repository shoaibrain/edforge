import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';
import { RequestContext } from '../common/entities/base.entity';
import { ENDED_EMPLOYMENT } from './staff-lifecycle.service';

export const STAFF_NAMES_MAX_IDS = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StaffNameDto {
  staffId: string;
  name: string;
  role: string;
}

export interface StaffNamesResponseDto {
  items: StaffNameDto[];
}

/**
 * The names and roles of named staff at a school, for anyone with an active
 * role there, families included: what a school's directory board or a
 * letterhead already tells its families. The caller names the ids (no
 * listing), and an id that is not current staff at the school is left out, so
 * the answer says nothing about anyone outside the school. No contact detail,
 * photo or HR field is ever returned. Messaging uses it to label the teachers
 * a guardian or student may write to; StaffReadGuard still keeps staff
 * records themselves from portal accounts.
 */
@Injectable()
export class StaffNamesService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly staffReadScope: StaffReadScopeService,
  ) {}

  async names(schoolId: string, rawIds: unknown, context: RequestContext): Promise<StaffNamesResponseDto> {
    if (!(await academicFlagOn('acadStaffNamesRead', context.tenantId))) {
      throw new NotFoundException({ code: 'STAFF_NAMES_DISABLED', message: 'Not found' });
    }
    const ids = parseIds(rawIds);
    if (context.globalRole !== 'TenantAdmin' && !(await this.staffReadScope.memberSchools(context)).has(schoolId)) {
      throw new ForbiddenException({ code: 'STAFF_NAMES_SCHOOL_SCOPE', message: 'Requires a role at this school' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await this.dynamoDBClient.batchGetItems<Staff>(
      client,
      ids.map((id) => ({ tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(id) })),
    );
    const byId = new Map(rows.filter((r) => r.entityType === 'STAFF').map((r) => [r.staffId, r]));
    const items: StaffNameDto[] = [];
    for (const id of ids) {
      const staff = byId.get(id);
      const item = staff && staffNameAt(staff, schoolId);
      if (item) items.push(item);
    }
    return { items };
  }
}

/** Name and role at the school when the person is current staff there; undefined otherwise. */
export function staffNameAt(staff: Staff, schoolId: string): StaffNameDto | undefined {
  if (staff.archivedAt || staff.status === 'inactive' || ENDED_EMPLOYMENT.has(staff.employmentStatus)) return undefined;
  const here = (staff.schoolAssignments ?? []).find((a) => a.schoolId === schoolId && !a.endDate);
  if (staff.primarySchoolId !== schoolId && !here) return undefined;
  const name = `${staff.firstName ?? ''} ${staff.lastSurname ?? ''}`.trim();
  if (!name) return undefined;
  return { staffId: staff.staffId, name, role: here?.role ?? staff.role };
}

function parseIds(raw: unknown): string[] {
  const parts = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => (typeof v === 'string' ? v.split(',') : []))
    .map((v) => v.trim())
    .filter(Boolean);
  const ids = [...new Set(parts)];
  if (ids.length === 0 || ids.length > STAFF_NAMES_MAX_IDS || !ids.every((id) => UUID_RE.test(id))) {
    throw new BadRequestException({ code: 'STAFF_NAMES_IDS_INVALID', message: `ids takes 1 to ${STAFF_NAMES_MAX_IDS} staff ids, comma separated` });
  }
  return ids;
}
