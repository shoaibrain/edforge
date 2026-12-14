/**
 * ACAD-4.B01 (#1252.1, ADR-05) — section-association write authority. A staff
 * member on a classroom today (3.B09 `staff[]` with its dated history, or the
 * legacy `primaryTeacherId`/`coTeacherIds`) may write that classroom's
 * classwork, marks and section attendance although their role lacks the
 * permission. School-wide grants are untouched: this is only consulted after
 * the permission check said no.
 *
 * Staged behind `acadSectionStaffWrite`: off never grants, warn logs and
 * counts `AcadSectionStaffWrite` for each would-be grant but still refuses,
 * enforce grants.
 */
import { Injectable, Logger } from '@nestjs/common';
import { flaggedRefusal, academicFlag, localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import { IdentityClientService } from './identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../entities/base.entity';
import type { CourseSection } from '../entities/course.entity';
import { requestedRoleContext } from '../role-context';
import { teachesOnDate } from '../../sections/section-staff';

const STAFF_ROLES = new Set(['Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff']);

export interface SectionStaffWriteRequest {
  schoolId: string;
  sectionId?: string;
  /** The course the write names, when it names one: it must be the classroom's. */
  courseId?: string;
  route: string;
}

@Injectable()
export class SectionStaffAuthorityService {
  private readonly logger = new Logger(SectionStaffAuthorityService.name);

  constructor(
    private readonly identityClient: IdentityClientService,
    private readonly dynamoDBClient: DynamoDBClientService,
  ) {}

  /** Whether a write the permission check refused is granted by the caller's place on the classroom. */
  async grants(context: RequestContext, request: SectionStaffWriteRequest, today?: string): Promise<boolean> {
    const mode = await academicFlag('acadSectionStaffWrite', context.tenantId);
    if (mode !== 'warn' && mode !== 'enforce') return false;
    today ??= localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
    if (!request.sectionId || !(await this.onStaff(context, request, today))) return false;
    this.logger.warn(
      `section staff write: route=${request.route} mode=${mode} userId=${context.userId} sectionId=${request.sectionId} schoolId=${request.schoolId}`,
    );
    return flaggedRefusal(mode, 'AcadSectionStaffWrite', { service: 'academics', route: request.route });
  }

  private async onStaff(context: RequestContext, request: SectionStaffWriteRequest, today: string): Promise<boolean> {
    const acting = requestedRoleContext();
    if (acting === 'Parent' || acting === 'Student') return false;
    const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const held = await this.identityClient.getUserRole(context.userId, request.schoolId, httpContext, context.email, context.emailVerified);
    if (!held || !(held.roles ?? [held.role]).some((r) => STAFF_ROLES.has(r))) return false;
    const staffId = held.staffId ?? (await this.identityClient.getOwnStaffId(context.userId, context)).staffId;
    if (!staffId) return false;

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem<CourseSection>(
      client, context.tenantId, EntityKeyBuilder.section(request.schoolId, request.sectionId!),
    );
    if (!section || section.isActive === false || section.schoolId !== request.schoolId) return false;
    if (request.courseId && section.courseId !== request.courseId) return false;
    return teachesOnDate(section, staffId, today);
  }
}
