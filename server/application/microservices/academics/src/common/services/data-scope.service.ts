/**
 * Data Scope Service — Row-level security for ABAC
 *
 * Determines what data a user can access based on their school role.
 * Inspired by Ed-Fi Analytics Middle Tier data scope patterns:
 *
 *   - School scope: Principal, VicePrincipal, Staff, Counselor, Nurse, Accountant
 *     → can view all data within their school
 *   - Section scope: Teacher
 *     → can only view data for students in their assigned sections
 *   - Student scope: Parent (children), Student (self)
 *     → can only view data for specific student IDs
 *
 * Usage:
 *   const scope = await dataScopeService.resolveScope(userId, schoolId, context);
 *   if (scope.type === 'section') {
 *     // filter results to scope.studentIds
 *   }
 *
 * Design: Fail-closed by default — if scope resolution fails, access is denied.
 * Set DATA_SCOPE_FAIL_CLOSED=false to opt out (not recommended for production).
 */

import { BadRequestException, Injectable, Logger, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, flaggedRefusal, queryEveryPage, recordCoreMetric, academicFlag, academicFlagOn, localIsoDate } from '@app/common-utils';
import { IdentityClientService } from './identity-client.service';
import { DynamoDBClientService } from './dynamodb-client.service';
import { RequestContext, GSIKeyBuilder, EntityKeyBuilder } from '../entities';
import type { CourseSection } from '../entities/course.entity';
import { teachesOnDate } from '../../sections/section-staff';
import { addDaysUTC } from '../school-calendar';
import { readCoverLinks } from '../../sections/cover-offer.entity';
import type { SectionEnrollment } from '../entities/section-enrollment.entity';
import type { Student } from '../entities/student.entity';
import type { GuardianLink } from '../entities/guardian-link.entity';
import { recordScopeEmailFallback, scopeEmailFallbackEnabled } from '../utils/scope-metrics';
import { ROLE_CONTEXTS, requestedRoleContext, type RoleContext } from '../role-context';
import { readingGuardians } from '../record-access';

/**
 * Data scope describing what rows a user can access
 */
export interface DataScope {
  /** Scope level: school (all data), section (teacher's students), student (specific IDs) */
  type: 'school' | 'section' | 'student';
  schoolId: string;
  /** Section IDs the user is assigned to (section scope) */
  sectionIds?: string[];
  /** Student IDs the user can access (section/student scope) */
  studentIds?: string[];
  /** The user's resolved role at this school */
  role?: string;
  /** Nurse or Principal, when the user holds it here but acts in another role. */
  recordReaderRole?: string;
  /** The role row at this school is a view-only review grant. */
  readOnlyGrant?: boolean;
  /** Section scope: each section's course and its active students (B1 — teacher score entry per course) */
  sections?: Array<{ sectionId: string; courseId?: string; studentIds: string[] }>;
  /**
   * Section scope: classrooms of a school year that ended more than 30 days ago. Their students are
   * not in `studentIds`; only the marks and attendance of those classrooms stay open (`filterByWorkScope`).
   */
  pastRosters?: Array<{ sectionId: string; studentIds: string[] }>;
  /** Section scope: the teacher's staff id, for checks on their position in a classroom. */
  staffId?: string;
  /** #2392: set only on a `withCover` result — the one day the added classroom is held. */
  coverDate?: string;
}

/**
 * #2392 — `DataScopeService.withCover` for its only consumers (section
 * attendance, classwork). A school scope, or a classroom already held, needs
 * no cover lookup.
 */
export function coverScope(
  service: Pick<DataScopeService, 'withCover'>,
  scope: DataScope,
  schoolId: string,
  sectionId: string,
  context: RequestContext,
  date?: string,
): Promise<DataScope> {
  if (scope.type !== 'section' || scope.sectionIds?.includes(sectionId)) return Promise.resolve(scope);
  return service.withCover(scope, schoolId, sectionId, context, date);
}

/** Roles that get full school-level data access */
const SCHOOL_SCOPE_ROLES = new Set([
  'Principal',
  'VicePrincipal',
  'Accountant',
  'Counselor',
  'Nurse',
  'Staff',
]);

/** Staff roles, most senior first — the role `X-Role-Context: Staff` acts in. */
const STAFF_ROLE_ORDER = ['Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff', 'Librarian', 'Support'];

/** Fail-closed by default; set to 'false' to opt out */
const FAIL_CLOSED = process.env.DATA_SCOPE_FAIL_CLOSED !== 'false';

/** Scope cache TTL: 5 minutes (matches permission cache) */
const SCOPE_CACHE_TTL_MS = parseInt(process.env.SCOPE_CACHE_TTL_MS || '300000', 10);
const SCOPE_CACHE_MAX_SIZE = 200;

interface ScopeCacheEntry {
  data: DataScope;
  cachedAt: number;
}

/** How long after a school year's last day its classrooms still open their students' records (access policy). */
const PAST_YEAR_GRACE_DAYS = 30;

@Injectable()
export class DataScopeService {
  private readonly logger = new Logger(DataScopeService.name);

  /** In-memory cache: userId:schoolId → resolved DataScope */
  private readonly scopeCache = new Map<string, ScopeCacheEntry>();

  constructor(
    private readonly identityClient: IdentityClientService,
    private readonly dynamoDBClient: DynamoDBClientService,
  ) {}

  /**
   * Resolve the data scope for a user at a specific school.
   *
   * @param userId - The user whose scope to resolve
   * @param schoolId - The school context
   * @param context - Academics RequestContext (with email, jwtToken, etc.)
   * @returns DataScope describing what data the user can access
   */
  async resolveScope(
    userId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<DataScope> {
    const start = Date.now();

    // TenantAdmin sees everything
    if (context.role === 'TenantAdmin') {
      this.logger.debug(`resolveScope: userId=${userId} schoolId=${schoolId} role=TenantAdmin → school scope (bypass)`);
      return { type: 'school', schoolId, role: 'TenantAdmin' };
    }

    const requested = requestedRoleContext();
    if (requested !== undefined && !(ROLE_CONTEXTS as readonly string[]).includes(requested)) {
      throw new BadRequestException({ code: 'INVALID_ROLE_CONTEXT', message: `X-Role-Context must be one of ${ROLE_CONTEXTS.join(', ')}` });
    }

    // Check scope cache
    const cacheKey = `${userId}:${schoolId}:${requested ?? ''}`;
    const cached = this.scopeCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < SCOPE_CACHE_TTL_MS) {
      this.logger.debug(`resolveScope: userId=${userId} schoolId=${schoolId} cache=HIT type=${cached.data.type}`);
      return cached.data;
    }
    this.logger.debug(`resolveScope: userId=${userId} schoolId=${schoolId} cache=MISS`);

    try {
      // Build HTTP context for identity service calls
      const httpContext = {
        tenantId: context.tenantId,
        userId: context.userId,
        jwtToken: context.jwtToken,
        userRole: context.role,
      };

      // Look up the user's role at this school via identity service
      const roleResponse = await this.identityClient.getUserRole(
        userId, schoolId, httpContext, context.email, context.emailVerified,
      );

      if (!roleResponse) {
        // No role at this school — deny access (null means 404 from identity service)
        this.logger.warn(`No role found for user ${userId} at school ${schoolId} — denying access`);
        throw new ForbiddenException('No role found at this school');
      }

      const { staffId } = roleResponse;
      const role = this.actingRole(roleResponse, requested as RoleContext | undefined, userId, schoolId);

      let scope: DataScope;

      // School-level roles: see all data in the school
      if (SCHOOL_SCOPE_ROLES.has(role)) {
        scope = { type: 'school', schoolId, role };
      } else if (role === 'Teacher') {
        // Teacher: section-scoped (see only their students)
        if (!staffId && roleResponse.staffLinkUnread) {
          throw this.scopeUnavailable('Caller', `${userId} at ${schoolId}`, new Error('own staff link unread'));
        }
        if (!staffId) {
          // Fail-closed: Teacher without staffId gets empty scope, not school-wide
          this.logger.warn(`Teacher ${userId} has no staffId — restricting to empty scope`);
          scope = { type: 'section', schoolId, sectionIds: [], studentIds: [], role: 'Teacher' };
        } else {
          scope = await this.resolveTeacherScope(staffId, schoolId, context);
        }
      } else if (role === 'Parent') {
        // Parent: student-scoped (see only their children's data)
        scope = await this.resolveParentScope(userId, schoolId, context);
      } else if (role === 'Student') {
        // Student: self-scoped (see only their own data)
        scope = await this.resolveStudentScope(userId, schoolId, context);
      } else if (role === 'Librarian' || role === 'Support') {
        // No student records; the library's own loan desk allows the Librarian itself.
        scope = { type: 'section', schoolId, sectionIds: [], studentIds: [], role };
      } else {
        // Unknown role — fail-closed
        this.logger.warn(`Unknown role '${role}' for user ${userId} — denying access`);
        throw new ForbiddenException(`Role '${role}' does not have a defined data scope`);
      }

      this.logger.debug(
        `resolveScope: userId=${userId} schoolId=${schoolId} resolved type=${scope.type} role=${scope.role} ` +
        `sections=${scope.sectionIds?.length ?? 'n/a'} students=${scope.studentIds?.length ?? 'n/a'} ${Date.now() - start}ms`,
      );
      const reader = roleResponse.roles?.find((r) => r === 'Nurse' || r === 'Principal');
      if (reader && reader !== role) scope.recordReaderRole = reader;
      if (roleResponse.readOnly) scope.readOnlyGrant = true;
      this.cacheScope(cacheKey, scope);
      return scope;
    } catch (error: any) {
      // Re-throw ForbiddenException directly (from null-role or inner scope checks),
      // and a scope read that could not finish (CORE-5.B06) as the 503 it is.
      if (error instanceof ForbiddenException || error instanceof ServiceUnavailableException) {
        throw error;
      }

      // Configurable fail mode: fail-closed (default) answers 503 "try again", fail-open returns school scope
      if (FAIL_CLOSED) {
        throw this.scopeUnavailable('Caller', `${userId} at ${schoolId}`, error);
      }
      // Fail-open (opt-in only): if scope resolution fails, default to school scope
      this.logger.error(`Scope resolution failed for ${userId} at ${schoolId} (fail-open): ${error.message}`);
      return { type: 'school', schoolId };
    }
  }

  /**
   * CORE-4.B09 (GP-06) — the role a request acts in. Without `X-Role-Context`
   * it is the primary role (the most senior; a staff role whenever the caller
   * holds one). `Staff` takes the most senior staff role held, `Parent` and
   * `Student` that role; a role the caller does not hold at the school is 403.
   */
  private actingRole(
    held: { role: string; roles?: string[] },
    requested: RoleContext | undefined,
    userId: string,
    schoolId: string,
  ): string {
    if (!requested) return held.role;
    const roles = held.roles ?? [held.role];
    const role = requested === 'Staff'
      ? STAFF_ROLE_ORDER.includes(held.role) ? held.role : STAFF_ROLE_ORDER.find((r) => roles.includes(r))
      : roles.includes(requested) ? requested : undefined;
    if (!role) {
      this.logger.warn(`X-Role-Context ${requested} refused: user ${userId} holds [${roles.join(', ')}] at ${schoolId}`);
      throw new ForbiddenException({ code: 'ROLE_CONTEXT_NOT_HELD', message: `You do not hold a ${requested} role at this school` });
    }
    return role;
  }

  /**
   * The students linked to the caller themselves, whatever role scope they
   * hold at the school: children whose guardian record names the user, and a
   * student record whose portal user is the user. A Teacher who is also a
   * Parent gets their own children here, not their class; a Staff member who
   * is also a Parent gets their children, not the school. Links are by user
   * id only, never by email.
   *
   * A failed read is 503 SCOPE_UNAVAILABLE (CORE-5.B06).
   */
  async resolveLinkedScope(
    userId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<DataScope> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const studentIds = new Set<string>();
      let startKey: Record<string, any> | undefined;
      do {
        const page = await this.dynamoDBClient.queryGSI<Student>(
          client,
          'GSI1',
          GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
          'STUDENT#',
          'begins_with',
          'entityType = :entityType',
          { ':entityType': 'STUDENT' },
          undefined,
          1000,
          true,
          startKey,
        );
        for (const student of page.items) {
          const isGuardian = readingGuardians(student).some(g => g.userId === userId);
          const isSelf = !!student.portalUserId && student.portalUserId === userId;
          if (isGuardian || isSelf) studentIds.add(student.studentId);
        }
        startKey = page.lastEvaluatedKey
          ? (JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) as Record<string, any>)
          : undefined;
      } while (startKey);

      return { type: 'student', schoolId, studentIds: [...studentIds], role: 'Linked' };
    } catch (error: any) {
      throw this.scopeUnavailable('Linked', userId, error);
    }
  }

  /** The students a staff member teaches today, whatever their main role at the school; classrooms covered today included. */
  async resolveTeachingScope(staffId: string, schoolId: string, context: RequestContext): Promise<DataScope> {
    let scope = await this.resolveTeacherScope(staffId, schoolId, context);
    if (!(await academicFlagOn('acadCoverOffers', context.tenantId))) return scope;
    const timeZone = await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const links = await readCoverLinks(this.dynamoDBClient, client, context.tenantId, schoolId, localIsoDate(timeZone ?? null), staffId);
    for (const { sectionId } of links) scope = await this.withCover({ ...scope, staffId }, schoolId, sectionId, context);
    return scope;
  }

  /**
   * Resolve a teacher's section scope by looking up their assigned sections
   * and the students enrolled in those sections.
   *
   * A failed read is 503 SCOPE_UNAVAILABLE (CORE-5.B06), never school-wide or empty.
   */
  private async resolveTeacherScope(
    staffId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<DataScope> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      // #1628 R4B-1: the teacher's sections are the ones they are on today by
      // `teachesOnDate` (staff[] plus dated staffHistory), the same rule the
      // section-staff write grant and the "sections I teach" reads use.
      const today = localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
      // #2392: a classroom covered today is NOT added here. Section scope feeds
      // grades, records and exams; cover reaches only `withCover` consumers.
      const sections = (await this.everyGSI1Page<CourseSection>(
        client,
        GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        'SECTION#',
        'isActive = :isActive',
        { ':isActive': true },
      )).filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && teachesOnDate(s, staffId, today));

      const sectionIds = sections.map(s => s.sectionId);

      if (sectionIds.length === 0) {
        this.logger.debug(`Teacher ${staffId} has no sections at school ${schoolId}`);
        return { type: 'section', schoolId, sectionIds: [], studentIds: [], role: 'Teacher', staffId };
      }

      // Get enrolled students for all sections in parallel
      const studentIdSet = new Set<string>();
      const enrollmentResults = await Promise.all(
        sectionIds.map(sectionId =>
          this.everyGSI1Page<SectionEnrollment>(
            client,
            GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
            `SEC_ENROLL#${sectionId}#`,
            'isActive = :isActive',
            { ':isActive': true },
          ),
        ),
      );
      const sectionScopes = sections.map((section, i) => ({
        sectionId: section.sectionId,
        courseId: section.courseId,
        studentIds: enrollmentResults[i].map((e) => e.studentId).filter((id): id is string => !!id),
      }));
      // A student's records follow this year's classrooms; an ended year's keep only the work done in them.
      const ended = await this.endedYears(sections, schoolId, context, today);
      const pastRosters: NonNullable<DataScope['pastRosters']> = [];
      sectionScopes.forEach((sectionScope, i) => {
        if (ended.has(sections[i].academicYearId)) {
          pastRosters.push({ sectionId: sectionScope.sectionId, studentIds: sectionScope.studentIds });
        } else {
          for (const studentId of sectionScope.studentIds) studentIdSet.add(studentId);
        }
      });

      const studentIds = Array.from(studentIdSet);
      this.logger.debug(
        `Teacher ${staffId} scope: ${sectionIds.length} sections, ${studentIds.length} students`,
      );

      return {
        type: 'section',
        schoolId,
        sectionIds,
        studentIds,
        role: 'Teacher',
        sections: sectionScopes,
        ...(pastRosters.length && { pastRosters }),
        staffId,
      };
    } catch (error: any) {
      throw this.scopeUnavailable('Teacher', staffId, error);
    }
  }
  /** The school years, among these classrooms', that ended more than `PAST_YEAR_GRACE_DAYS` before `today`. */
  private async endedYears(sections: CourseSection[], schoolId: string, context: RequestContext, today: string): Promise<Set<string>> {
    if (!sections.some((s) => s.academicYearId)) return new Set();
    const current = await this.identityClient?.getCurrentAcademicYear?.(schoolId, context);
    const years = current ? [current] : [];
    // Most teachers hold classrooms of the current year only, so the full list is read only past it.
    if (sections.some((s) => s.academicYearId && s.academicYearId !== current?.yearId)) {
      years.push(...((await this.identityClient?.getAcademicYears?.(schoolId, context)) ?? []));
    }
    return new Set(years.filter((y) => y.endDate && addDaysUTC(y.endDate.slice(0, 10), PAST_YEAR_GRACE_DAYS) < today).map((y) => y.yearId));
  }

  /**
   * #2392 — cover scope. A teacher who accepted a cover for `sectionId` today
   * gets that one classroom (and its active students) added to `scope`, for
   * the caller's use only: the result is never cached and never joins
   * `resolveScope`. Only section attendance and classwork call this, so a
   * cover never reaches grades, gradebook, assessments, exams, results,
   * student records or the lesson log.
   *
   * `date`, when given, is the day the request is about (an attendance date):
   * it must be the cover day, which is always today. Flag `acadCoverOffers`
   * off, another role, another day or a failed read: `scope` is returned as is.
   */
  async withCover(scope: DataScope, schoolId: string, sectionId: string, context: RequestContext, date?: string): Promise<DataScope> {
    if (scope.type !== 'section' || !scope.staffId || scope.schoolId !== schoolId || this.isSectionInScope(scope, sectionId)) return scope;
    if (!(await academicFlagOn('acadCoverOffers', context.tenantId))) return scope;
    const staffId = scope.staffId;
    try {
      const today = localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
      if (date !== undefined && date !== today) return scope;
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const links = await readCoverLinks(this.dynamoDBClient, client, context.tenantId, schoolId, today, staffId);
      if (!links.some((l) => l.sectionId === sectionId && l.staffId === staffId)) return scope;
      const section = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
      if (!section || section.isActive === false || section.schoolId !== schoolId) return scope;
      const enrolled = (await this.everyGSI1Page<SectionEnrollment>(
        client,
        GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        `SEC_ENROLL#${sectionId}#`,
        'isActive = :isActive',
        { ':isActive': true },
      )).map((e) => e.studentId).filter((id): id is string => !!id);
      return {
        ...scope,
        sectionIds: [...(scope.sectionIds ?? []), sectionId],
        studentIds: [...new Set([...(scope.studentIds ?? []), ...enrolled])],
        sections: [...(scope.sections ?? []), { sectionId, courseId: section.courseId, studentIds: enrolled }],
        coverDate: today,
      };
    } catch (error) {
      this.logger.warn(`Teacher ${staffId} cover scope unavailable: ${(error as Error)?.message}`);
      return scope;
    }
  }

  /**
   * A parent's children at the school (CORE-5.B05, GP-04): the parent's own
   * `GUARDIAN_LINK#{userId}#` rows, each checked against the student row: the
   * student exists, is at this school and still names the user as a guardian.
   *
   * A failed read is 503 SCOPE_UNAVAILABLE (CORE-5.B06).
   */
  private async resolveParentScope(
    userId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<DataScope> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const studentIds = await this.linkedChildren(client, userId, schoolId, context.tenantId);

      this.logger.debug(
        `Parent ${userId} scope: ${studentIds.length} student(s) at school ${schoolId}`,
      );

      return { type: 'student', schoolId, studentIds, role: 'Parent' };
    } catch (error: any) {
      throw this.scopeUnavailable('Parent', userId, error);
    }
  }

  private async linkedChildren(client: DynamoDBDocumentClient, userId: string, schoolId: string, tenantId: string): Promise<string[]> {
    const links: GuardianLink[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<GuardianLink>(
        client, tenantId, EntityKeyBuilder.guardianLinkPrefix(userId), undefined, undefined, undefined, 1000, startKey,
      );
      links.push(...page.items);
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);

    const studentIds = [...new Set(links.map(l => l.studentId))];
    const students = await Promise.all(
      studentIds.map(id => this.dynamoDBClient.getItem<Student>(client, tenantId, EntityKeyBuilder.student(id))),
    );
    return students
      .filter((student): student is Student =>
        !!student
        && student.primarySchoolId === schoolId
        && readingGuardians(student).some(g => g.userId === userId))
      .map(student => student.studentId);
  }

  /** Every student on the school roster (GSI1), all pages. */
  private async schoolStudents(client: DynamoDBDocumentClient, schoolId: string, tenantId: string): Promise<Student[]> {
    const students: Student[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<Student>(
        client,
        'GSI1',
        GSIKeyBuilder.schoolScope(tenantId, schoolId),
        'STUDENT#',
        'begins_with',
        'entityType = :entityType',
        { ':entityType': 'STUDENT' },
        undefined,
        1000,
        true,
        startKey,
      );
      students.push(...page.items);
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);
    return students;
  }

  /**
   * Resolve a student's scope — they can only see their own data.
   *
   * Matches the logged-in user to a student record by:
   *   1. portalUserId === userId (direct link set during portal provisioning)
   *   2. email match, only for records with no portalUserId (counted)
   *
   * A failed read is 503 SCOPE_UNAVAILABLE (CORE-5.B06).
   */
  private async resolveStudentScope(
    userId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<DataScope> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const students = await this.schoolStudents(client, schoolId, context.tenantId);

      // Match by portalUserId; email only for records with no portal link and
      // only for a verified email (FIN-H.4). Each email match, or refusal, is counted.
      const email = context.email;
      const studentIds: string[] = [];
      let byEmail = false;
      let refused: 'refused_unverified' | 'refused_disabled' | undefined;
      const fallbackOn = scopeEmailFallbackEnabled();
      for (const student of students) {
        if (student.portalUserId) {
          if (student.portalUserId === userId) studentIds.push(student.studentId);
          continue;
        }
        if (student.email && email && student.email.toLowerCase() === email.toLowerCase()) {
          if (!fallbackOn || context.emailVerified !== true) {
            refused = fallbackOn ? 'refused_unverified' : 'refused_disabled';
            continue;
          }
          studentIds.push(student.studentId);
          byEmail = true;
        }
      }
      if (byEmail) recordScopeEmailFallback('student');
      if (refused) recordScopeEmailFallback('student', refused);

      this.logger.debug(
        `Student ${userId} scope: ${studentIds.length} student record(s) at school ${schoolId}`,
      );

      return { type: 'student', schoolId, studentIds, role: 'Student' };
    } catch (error: any) {
      throw this.scopeUnavailable('Student', userId, error);
    }
  }

  /**
   * CORE-5.B06 (GP-01 rank 6) — a scope read that fails is a 503, never an
   * empty scope: an empty list told a parent they had no children and a
   * teacher they had no class, while the store was only unavailable.
   */
  private scopeUnavailable(role: string, subjectId: string, error: { message?: string }): ServiceUnavailableException {
    this.logger.error(`${role} scope resolution failed for ${subjectId}: ${error?.message}`);
    recordCoreMetric('ScopeUnavailable', { service: 'academics', role });
    return new ServiceUnavailableException({ code: 'SCOPE_UNAVAILABLE', message: 'Unable to resolve data scope right now; try again' });
  }

  /**
   * Check if a specific student ID is within the user's data scope.
   */
  isStudentInScope(scope: DataScope, studentId: string): boolean {
    if (scope.type === 'school') return true;
    const inScope = scope.studentIds?.includes(studentId) ?? false;
    this.logger.debug(`isStudentInScope: studentId=${studentId} scopeType=${scope.type} result=${inScope}`);
    return inScope;
  }

  /**
   * `isStudentInScope` for one student's record (CORE-2.B01, XM-02). A school
   * scope says nothing about the student, so it used to admit any student id
   * in the tenant. A school-scope caller must also be at the student's school: the student's
   * `primarySchoolId`, or — POL-05 recommended default, historical access — a
   * school the student was enrolled at. TenantAdmin is not bound.
   */
  async checkStudentInScope(scope: DataScope, studentId: string, context: RequestContext): Promise<boolean> {
    if (scope.type !== 'school') return this.isStudentInScope(scope, studentId);
    if (scope.role === 'TenantAdmin' || context.role === 'TenantAdmin') return true;
    if (await this.studentAttendsSchool(studentId, scope.schoolId, context)) return true;
    this.logger.warn(`student read scope: refused role=${scope.role} userId=${context.userId} studentId=${studentId} schoolId=${scope.schoolId}`);
    return false;
  }

  private async studentAttendsSchool(studentId: string, schoolId: string, context: RequestContext): Promise<boolean> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDBClient.getItem<{ primarySchoolId?: string }>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) return false;
    if (student.primarySchoolId === schoolId) return true;
    const past = await this.dynamoDBClient.queryGSI<{ schoolId?: string }>(
      client,
      'GSI2',
      studentId,
      'ENROLLMENT#',
      'begins_with',
      'tenantId = :tenantId AND schoolId = :schoolId',
      { ':tenantId': context.tenantId, ':schoolId': schoolId },
    );
    return past.items.length > 0;
  }

  /**
   * ACAD-1.B14 — a classwork or section-attendance write names a classroom, and
   * the classroom must be in the caller's scope at this school. Staged behind
   * `acadSectionWriteScope`: off skips the check, warn counts would-be refusals.
   */
  async checkSectionWrite(
    schoolId: string,
    sectionId: string,
    context: RequestContext,
    route: string,
    scope?: DataScope,
    /** #2392: admit a classroom the caller covers today (section attendance and classwork only). */
    cover?: boolean,
  ): Promise<void> {
    const mode = await academicFlag('acadSectionWriteScope', context.tenantId);
    if (mode !== 'warn' && mode !== 'enforce') return;
    let resolved: DataScope;
    let writable: boolean;
    try {
      resolved = scope ?? await this.resolveScope(context.userId, schoolId, context);
      if (cover) resolved = await coverScope(this, resolved, schoolId, sectionId, context);
      writable = await this.sectionWritable(resolved, schoolId, sectionId, context);
    } catch (error) {
      // Warn must never refuse a write that succeeded before the check existed.
      if (mode === 'enforce') throw error;
      this.logger.warn(`section write scope: check failed route=${route} userId=${context.userId} sectionId=${sectionId} schoolId=${schoolId} mode=${mode} error=${(error as Error)?.name}`);
      flaggedRefusal(mode, 'AcadSectionWriteScope', { service: 'academics', route, reason: 'check_failed' });
      return;
    }
    if (writable) return;
    this.logger.warn(`section write scope: refused route=${route} role=${resolved.role} userId=${context.userId} sectionId=${sectionId} schoolId=${schoolId} mode=${mode}`);
    if (flaggedRefusal(mode, 'AcadSectionWriteScope', { service: 'academics', route, reason: 'out_of_scope' })) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'This classroom is outside your access.' });
    }
  }

  private async sectionWritable(scope: DataScope, schoolId: string, sectionId: string, context: RequestContext): Promise<boolean> {
    if (scope.schoolId !== schoolId || !this.isSectionInScope(scope, sectionId)) return false;
    if (scope.type !== 'school') return true;
    // A school scope admits any section id, so the classroom must exist at this school.
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem<CourseSection>(
      client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId),
    );
    return !!section && section.isActive !== false;
  }

  private everyGSI1Page<T>(
    client: DynamoDBDocumentClient,
    partition: string,
    skPrefix: string,
    filter: string,
    values: Record<string, unknown>,
  ): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(
        client, 'GSI1', partition, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  /**
   * Check if a specific section ID is within the user's data scope.
   */
  isSectionInScope(scope: DataScope, sectionId: string): boolean {
    if (scope.type === 'school') return true;
    if (scope.type === 'section') {
      return scope.sectionIds?.includes(sectionId) ?? false;
    }
    return false;
  }

  /**
   * Filter an array of items to only those within scope.
   * Items must have a studentId property.
   */
  filterByStudentScope<T extends { studentId?: string }>(scope: DataScope, items: T[]): T[] {
    if (scope.type === 'school') return items;
    if (!scope.studentIds || scope.studentIds.length === 0) return [];
    const studentIdSet = new Set(scope.studentIds);
    const filtered = items.filter(item => item.studentId && studentIdSet.has(item.studentId));
    this.logger.debug(`filterByStudentScope: input=${items.length} output=${filtered.length} scopeType=${scope.type}`);
    return filtered;
  }

  /**
   * Filter an array of items to only those sections within scope.
   * Items must have a sectionId property.
   */
  filterBySectionScope<T extends { sectionId?: string }>(scope: DataScope, items: T[]): T[] {
    if (scope.type === 'school') return items;
    if (!scope.sectionIds || scope.sectionIds.length === 0) return [];
    const sectionIdSet = new Set(scope.sectionIds);
    const filtered = items.filter(item => item.sectionId && sectionIdSet.has(item.sectionId));
    this.logger.debug(`filterBySectionScope: input=${items.length} output=${filtered.length} scopeType=${scope.type}`);
    return filtered;
  }

  /**
   * Cache a resolved scope with LRU eviction.
   */
  private cacheScope(key: string, scope: DataScope): void {
    if (this.scopeCache.size >= SCOPE_CACHE_MAX_SIZE) {
      const oldest = this.scopeCache.keys().next().value;
      if (oldest) this.scopeCache.delete(oldest);
    }
    this.scopeCache.set(key, { data: scope, cachedAt: Date.now() });
  }

  /**
   * Invalidate cached scope for a specific user at a school.
   * Called when a user's role changes (Task 6.2).
   */
  invalidateScope(userId: string, schoolId: string): void {
    // Entries are kept per X-Role-Context (`user:school:context`).
    const prefix = `${userId}:${schoolId}:`;
    for (const key of [...this.scopeCache.keys()]) {
      if (key.startsWith(prefix)) this.scopeCache.delete(key);
    }
    this.logger.debug(`Scope cache invalidated for ${userId}:${schoolId}`);
  }
}
