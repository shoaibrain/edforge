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
 *
 * #2392: a teacher covering the classroom today (accepted cover, while
 * `acadCoverOffers` is on) is on it for classwork and section attendance
 * routes only — never grades, the lesson log or the diary.
 */
import { Injectable, Logger } from '@nestjs/common';
import { flaggedRefusal, academicFlag, academicFlagOn, localIsoDate, permissionCheckUnavailable } from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import { IdentityClientService } from './identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../entities/base.entity';
import type { CourseSection } from '../entities/course.entity';
import { requestedRoleContext } from '../role-context';
import { teachesOnDate } from '../../sections/section-staff';
import { readCoverLinks } from '../../sections/cover-offer.entity';

/** #2392 — the only routes a cover grants: classwork and section attendance. */
const COVER_ROUTE = /^(ClassworkController|ClassworkAttachmentsController|SectionAttendanceController)\./;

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
    const own = held.staffId ? { staffId: held.staffId, failed: false } : await this.identityClient.getOwnStaffId(context.userId, context);
    const staffId = own.staffId;
    if (own.failed) throw permissionCheckUnavailable();
    if (!staffId) return false;

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem<CourseSection>(
      client, context.tenantId, EntityKeyBuilder.section(request.schoolId, request.sectionId!),
    );
    if (!section || section.isActive === false || section.schoolId !== request.schoolId) return false;
    if (request.courseId && section.courseId !== request.courseId) return false;
    if (teachesOnDate(section, staffId, today)) return true;
    return COVER_ROUTE.test(request.route) && this.coversToday(client, context, request, staffId, today);
  }

  private async coversToday(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    request: SectionStaffWriteRequest,
    staffId: string,
    today: string,
  ): Promise<boolean> {
    if (!(await academicFlagOn('acadCoverOffers', context.tenantId))) return false;
    try {
      const links = await readCoverLinks(this.dynamoDBClient, client, context.tenantId, request.schoolId, today, staffId);
      return links.some((l) => l.sectionId === request.sectionId && l.staffId === staffId);
    } catch (error) {
      this.logger.warn(`section staff write: cover links unavailable route=${request.route}: ${(error as Error)?.message}`);
      return false;
    }
  }
}
