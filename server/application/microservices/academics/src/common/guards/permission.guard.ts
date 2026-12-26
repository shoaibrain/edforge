/**
 * Permission Guard for Academics Service
 *
 * Enforces resource-level RBAC/ABAC permissions on academics endpoints.
 * Uses the identity service's permission check endpoint via HTTP (ECS Service Connect).
 *
 * Flow:
 * 1. Read @RequirePermission metadata from the handler
 * 2. Extract schoolId from route params / query / body
 * 3. TenantAdmin → bypass (no HTTP call)
 * 4. All others → call identity service checkPermission endpoint
 * 5. Denied → 403 with structured error
 *
 * Multi-role note: A user has ONE role per school. The identity service's
 * checkPermission resolves the user's role at the target school and evaluates
 * permissions including any per-user overrides (deny-wins logic).
 */

import {
  Inject,
  Injectable,
  Optional,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  PERMISSION_KEY,
  RequiredPermission,
} from '@app/auth/decorators/require-permission.decorator';
import { IdentityClientService } from '../services/identity-client.service';
import { AuditLoggerService } from '@app/logger';
import { SECTION_STAFF_WRITE_KEY } from '../decorators/section-staff-write.decorator';
import { RESIDENCE_WARDEN_AUTHORITY, RESIDENCE_WARDEN_ACCESS_KEY, type ResidenceWardenAuthority } from '../decorators/residence-warden-access.decorator';
import { SectionStaffAuthorityService } from '../services/section-staff-authority.service';
import { PORTAL_TIMETABLE_READ_KEY } from '../decorators/portal-timetable-read.decorator';
import { ALSO_PERMIT_KEY, type AlternativePermission } from '../decorators/also-permit.decorator';
import { DataScopeService, type DataScope } from '../services/data-scope.service';
import { PORTAL_RESULTS_READ_KEY } from '../decorators/portal-results-read.decorator';
import { ABSENCE_QUEUE_ACCESS_KEY } from '../decorators/absence-queue-access.decorator';
import { absenceQueueRolesOn, officeStaffAt } from '../../messaging/absence-access';
import { academicFlagOn, lookupUnavailable, permissionCheckUnavailable, lookupFailed } from '@app/common-utils';
import { SCHOOL_FROM_RECORD_KEY, type SchoolRecordKind } from '../decorators/school-from-record.decorator';
import { DynamoDBClientService } from '../services/dynamodb-client.service';
import { EntityKeyBuilder } from '../entities/base.entity';

/** Permission decision cache entry */
interface PermissionCacheEntry {
  allowed: boolean;
  cachedAt: number;
}

interface GuardRequest {
  user: { tenantId: string; userId: string; email: string; emailVerified?: boolean; globalRole: string };
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  headers?: { authorization?: string };
  /** The school this request was approved at; `@CheckedSchool()` hands it to the handler. */
  checkedSchoolId?: string;
  /** Set when an alternative permission could not be looked up. */
  alternativeUnavailable?: boolean;
  /** Set when the section-staff grant let the request through (ACAD-4.B01). */
  sectionStaffGrant?: string;
  /** Set when `@PortalResultsRead` let the request through: the service must keep to this scope. */
  portalResultsScope?: DataScope;
}

const PERMISSION_CACHE_TTL_MS = parseInt(process.env.PERMISSION_CACHE_TTL_MS || '300000', 10); // 5 min default
const PERMISSION_CACHE_MAX_SIZE = 10_000;

/**
 * R4B-8 — identity's permission check answers a write at an archived school
 * with `reason: 'SCHOOL_ARCHIVED'`, for TenantAdmin too, and checks that before
 * anything else. Writes therefore learn a school's archived state from that
 * answer, remembered per school for a minute, which bounds both how long a
 * cached allow outlives an archive and the extra identity calls (one per
 * school per minute per instance, and only for writes).
 */
export const SCHOOL_ARCHIVED = 'SCHOOL_ARCHIVED';
const READ_ACTIONS = new Set(['view', 'export']);
const SCHOOL_ARCHIVED_TTL_MS = parseInt(process.env.SCHOOL_ARCHIVED_CACHE_TTL_MS || '60000', 10);
const SCHOOL_ARCHIVED_CACHE_MAX_SIZE = 10_000;

function schoolArchivedError(): ConflictException {
  return new ConflictException({
    code: SCHOOL_ARCHIVED,
    errorCode: SCHOOL_ARCHIVED,
    message: 'This school is archived and read-only. A TenantAdmin can unarchive it.',
  });
}

/** What a permission-check answer says about the school: archived, not archived, or nothing (the check failed). */
function archivedStateOf(result: { allowed: boolean; reason?: string }): boolean | undefined {
  if (result.reason === SCHOOL_ARCHIVED) return true;
  if (lookupUnavailable(result)) return undefined;
  return false;
}


const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
@Injectable()
export class PermissionGuard implements CanActivate {
  private readonly logger = new Logger(PermissionGuard.name);
  private readonly auditLogger = new AuditLoggerService('academics-service');

  /** In-memory LRU permission decision cache */
  private readonly permissionCache = new Map<string, PermissionCacheEntry>();
  /** R4B-8 — `tenantId:schoolId` → archived, learned from identity's answers for writes. */
  private readonly schoolArchivedCache = new Map<string, { archived: boolean; cachedAt: number }>();

  constructor(
    private readonly reflector: Reflector,
    private readonly identityClient: IdentityClientService,
    @Optional() private readonly sectionStaff?: SectionStaffAuthorityService,
    @Optional() private readonly dataScope?: DataScopeService,
    @Optional() @Inject(RESIDENCE_WARDEN_AUTHORITY) private readonly wardens?: ResidenceWardenAuthority,
    @Optional() private readonly dynamoDBClient?: DynamoDBClientService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const permission = this.reflector.getAllAndOverride<RequiredPermission | undefined>(
      PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );

    // No decorator = no restriction
    if (!permission) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      throw new ForbiddenException('Authentication required');
    }

    // B1 (IDOR guard): collect every present schoolId across params, query, and
    // body; reject non-string/array values and reject any disagreement before
    // authorizing a single source.
    const schoolIdParam = permission.schoolIdParam || 'schoolId';
    let schoolId = this.extractConsistentSchoolId(request, schoolIdParam);
    request.checkedSchoolId = schoolId;

    const isWrite = !READ_ACTIONS.has(permission.action);
    const httpContextFor = () => ({
      tenantId: user.tenantId,
      userId: user.userId,
      jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      userRole: user.globalRole,
    });

    // TenantAdmin bypasses all permission checks, but not an archived school's read-only state
    if (user.globalRole === 'TenantAdmin') {
      if (isWrite && schoolId) {
        await this.assertSchoolNotArchived(user.userId, permission, schoolId, httpContextFor());
      }
      this.logger.debug(
        `ALLOW: TenantAdmin bypass — userId=${user.userId} ${permission.resource}:${permission.action} ${request.method} ${request.path}`,
      );
      return true;
    }

    if (!schoolId) {
      schoolId = await this.recordSchool(context, request);
      request.checkedSchoolId = schoolId;
    }

    if (!schoolId && permission.allowAnySchool) {
      return this.checkAnySchool(user, permission, request);
    }

    if (!schoolId) {
      this.logger.warn(
        `Permission check failed: no schoolId found for ${permission.resource}:${permission.action} ` +
        `(looked in params.${schoolIdParam}, query.${schoolIdParam}, body.${schoolIdParam})`,
        { userId: user.userId, path: request.path, method: request.method },
      );

      this.auditLogger.logPermissionDenied(
        { tenantId: user.tenantId, userId: user.userId },
        permission.resource,
        permission.action,
        undefined,
        `${request.method} ${request.path}`,
      );

      throw new BadRequestException(
        `Missing required parameter: ${schoolIdParam} (pass ?${schoolIdParam}=<schoolId> query parameter)`,
      );
    }

    // Check permission cache first
    const cacheKey = `${user.userId}:${schoolId}:${permission.resource}:${permission.action}`;
    const cached = this.permissionCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < PERMISSION_CACHE_TTL_MS) {
      // Move to end for LRU behavior (Map preserves insertion order)
      this.permissionCache.delete(cacheKey);
      this.permissionCache.set(cacheKey, cached);
      this.logger.debug(
        `${cached.allowed ? 'ALLOW' : 'DENY'}: cache=HIT userId=${user.userId} ${permission.resource}:${permission.action} schoolId=${schoolId}`,
      );
      if (!cached.allowed) {
        // A grant below lets a write through; an archived school refuses it first, as on the uncached path.
        if (isWrite) await this.assertSchoolNotArchived(user.userId, permission, schoolId, httpContextFor());
        if (await this.sectionStaffGrants(context, request, schoolId)) return true;
        if (await this.portalTimetableGrants(context, request, schoolId)) return true;
        if (await this.portalResultsGrants(context, request, schoolId)) return true;
        if (await this.wardenGrants(context, request, schoolId)) return true;
        if (await this.absenceQueueGrants(context, request, schoolId)) return true;
        if (await this.alternativeGrants(context, request, schoolId)) return true;
        if (request.alternativeUnavailable) throw permissionCheckUnavailable();
        throw new ForbiddenException(
          `Permission denied: ${permission.resource}:${permission.action}`,
        );
      }
      if (isWrite) await this.assertSchoolNotArchived(user.userId, permission, schoolId, httpContextFor());
      return true;
    }

    // Build HTTP request context for identity service call
    const httpContext = httpContextFor();

    const permStart = Date.now();
    const result = await this.identityClient.checkPermission(
      user.userId,
      permission.resource,
      permission.action,
      schoolId,
      httpContext,
    );
    this.logger.debug(
      `${result.allowed ? 'ALLOW' : 'DENY'}: cache=MISS userId=${user.userId} ${permission.resource}:${permission.action} schoolId=${schoolId} identityLatency=${Date.now() - permStart}ms`,
    );

    if (isWrite) {
      const archived = archivedStateOf(result);
      if (archived !== undefined) this.rememberSchoolArchived(user.tenantId, schoolId, archived);
      if (archived) throw schoolArchivedError();
    }

    const unavailable = lookupUnavailable(result);
    if (!unavailable) this.cachePermissionDecision(cacheKey, result.allowed);

    if (!result.allowed) {
      if (await this.sectionStaffGrants(context, request, schoolId)) return true;
      if (await this.portalTimetableGrants(context, request, schoolId)) return true;
      if (await this.portalResultsGrants(context, request, schoolId)) return true;
      if (await this.wardenGrants(context, request, schoolId)) return true;
      if (await this.absenceQueueGrants(context, request, schoolId)) return true;
      if (await this.alternativeGrants(context, request, schoolId)) return true;
      if (unavailable || request.alternativeUnavailable) throw permissionCheckUnavailable();
      this.logger.warn(
        `Permission denied: ${user.userId} for ${permission.resource}:${permission.action} ` +
        `at school ${schoolId} — ${result.reason}`,
      );

      // Structured audit log for compliance and alerting
      this.auditLogger.logPermissionDenied(
        { tenantId: user.tenantId, userId: user.userId, userEmail: user.email },
        permission.resource,
        permission.action,
        schoolId,
        `${request.method} ${request.path}`,
      );

      throw new ForbiddenException(
        `Permission denied: ${permission.resource}:${permission.action}`,
      );
    }

    return true;
  }

  /** The school of the record a `@SchoolFromRecord()` route addresses; undefined keeps the missing-school refusal. */
  private async recordSchool(context: ExecutionContext, request: GuardRequest): Promise<string | undefined> {
    const kind = this.reflector.getAllAndOverride<SchoolRecordKind | undefined>(SCHOOL_FROM_RECORD_KEY, [context.getHandler(), context.getClass()]);
    if (!kind || !this.dynamoDBClient) return undefined;
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const { id, examId, examCourseId, cardId } = request.params ?? {};
    let key: string | undefined;
    if (kind === 'student' && text(id)) key = EntityKeyBuilder.student(text(id)!);
    if (kind === 'examCourse' && text(examId) && text(examCourseId)) key = EntityKeyBuilder.examCourse(text(examId)!, text(examCourseId)!);
    const enrollmentId = text(request.query?.enrollmentId);
    if (kind === 'resultCard' && text(cardId) && enrollmentId) key = EntityKeyBuilder.resultCard(enrollmentId, text(cardId)!);
    if (!key) return undefined;
    const user = request.user;
    const client = await this.dynamoDBClient.getClient(user.tenantId, request.headers?.authorization?.replace('Bearer ', '') || '');
    const record = await this.dynamoDBClient.getItem<{ schoolId?: string; primarySchoolId?: string }>(client, user.tenantId, key);
    return (kind === 'student' ? record?.primarySchoolId : record?.schoolId) || undefined;
  }

  /** #1628 R4B-12: a tenant-wide read, allowed when the caller holds the permission at any of their schools. */
  private async checkAnySchool(user: GuardRequest['user'], permission: RequiredPermission, request: GuardRequest & { method?: string; path?: string }): Promise<boolean> {
    const cacheKey = `${user.userId}:*:${permission.resource}:${permission.action}`;
    const cached = this.permissionCache.get(cacheKey);
    let allowed: boolean;
    if (cached && Date.now() - cached.cachedAt < PERMISSION_CACHE_TTL_MS) {
      allowed = cached.allowed;
    } else {
      const result = await this.identityClient.checkPermissionAnySchool(user.userId, permission.resource, permission.action, {
        tenantId: user.tenantId,
        userId: user.userId,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
        userRole: user.globalRole,
      });
      if (lookupUnavailable(result)) throw permissionCheckUnavailable();
      allowed = result.allowed;
      this.cachePermissionDecision(cacheKey, allowed);
    }
    if (allowed) return true;
    this.auditLogger.logPermissionDenied(
      { tenantId: user.tenantId, userId: user.userId, userEmail: user.email },
      permission.resource,
      permission.action,
      undefined,
      `${request.method} ${request.path}`,
    );
    throw new ForbiddenException(`Permission denied: ${permission.resource}:${permission.action}`);
  }

  /** #1651: a refused ranged timetable read on a `@PortalTimetableRead()` route, granted to a Student or Parent of the school. */
  private async portalTimetableGrants(context: ExecutionContext, request: GuardRequest & { method?: string }, schoolId: string): Promise<boolean> {
    if (!this.dataScope) return false;
    if (!this.reflector.getAllAndOverride<boolean>(PORTAL_TIMETABLE_READ_KEY, [context.getHandler(), context.getClass()])) return false;
    const q = request.query ?? {};
    if (request.method !== 'GET' || q.view !== 'timetable' || typeof q.from !== 'string' || typeof q.to !== 'string') return false;
    const user = request.user;
    try {
      const scope = await this.dataScope.resolveScope(user.userId, schoolId, {
        userId: user.userId,
        tenantId: user.tenantId,
        email: user.email,
        emailVerified: user.emailVerified,
        role: user.globalRole,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      });
      return scope.type === 'student';
    } catch (error) {
      if (lookupFailed(error)) request.alternativeUnavailable = true;
      return false;
    }
  }

  /** A refused read on a `@PortalResultsRead()` route, granted to a Parent, Student or Teacher with `acadResultsRead` on. */
  private async portalResultsGrants(context: ExecutionContext, request: GuardRequest, schoolId: string): Promise<boolean> {
    if (!this.dataScope) return false;
    if (!this.reflector.getAllAndOverride<boolean>(PORTAL_RESULTS_READ_KEY, [context.getHandler(), context.getClass()])) return false;
    const user = request.user;
    try {
      if (!(await academicFlagOn('acadResultsRead', user.tenantId))) return false;
      const scope = await this.dataScope.resolveScope(user.userId, schoolId, {
        userId: user.userId,
        tenantId: user.tenantId,
        email: user.email,
        emailVerified: user.emailVerified,
        role: user.globalRole,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      });
      if (scope.type !== 'student' && scope.role !== 'Teacher') return false;
      request.portalResultsScope = scope;
      return true;
    } catch (error) {
      if (lookupFailed(error)) request.alternativeUnavailable = true;
      return false;
    }
  }

  /** #2403: a refused request on an `@AlsoPermit()` route, granted when the caller holds the alternative permission at the school. */
  private async alternativeGrants(context: ExecutionContext, request: GuardRequest, schoolId: string): Promise<boolean> {
    const alt = this.reflector.getAllAndOverride<AlternativePermission | undefined>(ALSO_PERMIT_KEY, [context.getHandler(), context.getClass()]);
    if (!alt) return false;
    const user = request.user;
    const cacheKey = `${user.userId}:${schoolId}:${alt.resource}:${alt.action}`;
    const cached = this.permissionCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < PERMISSION_CACHE_TTL_MS) return cached.allowed;
    try {
      const result = await this.identityClient.checkPermission(user.userId, alt.resource, alt.action, schoolId, {
        tenantId: user.tenantId,
        userId: user.userId,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
        userRole: user.globalRole,
      });
      if (lookupUnavailable(result)) request.alternativeUnavailable = true;
      else this.cachePermissionDecision(cacheKey, result.allowed);
      return result.allowed;
    } catch (error) {
      if (lookupFailed(error)) request.alternativeUnavailable = true;
      return false;
    }
  }

  /** #1947: a refused request on a `@ResidenceWardenAccess()` route, granted to a warden of a residence at the school. */
  private async wardenGrants(context: ExecutionContext, request: GuardRequest, schoolId: string): Promise<boolean> {
    if (!this.wardens) return false;
    if (!this.reflector.getAllAndOverride<boolean>(RESIDENCE_WARDEN_ACCESS_KEY, [context.getHandler(), context.getClass()])) return false;
    const user = request.user;
    try {
      return await this.wardens.grants({
        tenantId: user.tenantId,
        userId: user.userId,
        email: user.email,
        emailVerified: user.emailVerified,
        role: user.globalRole,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      }, schoolId);
    } catch (error) {
      if (lookupFailed(error)) request.alternativeUnavailable = true;
      return false;
    }
  }

  /** #2373: a refused request on an `@AbsenceQueueAccess()` route, granted with acadAbsenceQueueRoles on to the roles it names; Staff only when office staff. */
  private async absenceQueueGrants(context: ExecutionContext, request: GuardRequest, schoolId: string): Promise<boolean> {
    if (!this.dataScope) return false;
    const roles = this.reflector.getAllAndOverride<readonly string[] | undefined>(ABSENCE_QUEUE_ACCESS_KEY, [context.getHandler(), context.getClass()]);
    if (!roles?.length) return false;
    const user = request.user;
    try {
      if (!(await absenceQueueRolesOn(user))) return false;
      const scopeContext = {
        userId: user.userId,
        tenantId: user.tenantId,
        email: user.email,
        emailVerified: user.emailVerified,
        role: user.globalRole,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      };
      const scope = await this.dataScope.resolveScope(user.userId, schoolId, scopeContext);
      if (!roles.includes(scope.role ?? '')) return false;
      return scope.role !== 'Staff' || await officeStaffAt(this.identityClient, schoolId, scopeContext);
    } catch (error) {
      if (lookupFailed(error)) request.alternativeUnavailable = true;
      return false;
    }
  }

  /** ACAD-4.B01: a refused write on a `@SectionStaffWrite()` route, granted to staff on that classroom. */
  private async sectionStaffGrants(context: ExecutionContext, request: GuardRequest, schoolId: string): Promise<boolean> {
    if (!this.sectionStaff) return false;
    if (!this.reflector.getAllAndOverride<boolean>(SECTION_STAFF_WRITE_KEY, [context.getHandler(), context.getClass()])) return false;
    const user = request.user;
    // The grant binds one classroom, so the path, query and body must not name different ones.
    const pick = (key: string): string | undefined | null => {
      const values = new Set([request.params?.[key], request.query?.[key], request.body?.[key]].filter((v) => v !== undefined));
      if (values.size > 1) return null;
      const [value] = values;
      return typeof value === 'string' ? value : undefined;
    };
    const ids = { schoolId: pick('schoolId'), sectionId: pick('sectionId'), courseId: pick('courseId') };
    if (ids.schoolId === null || ids.sectionId === null || ids.courseId === null) return false;
    const granted = await this.sectionStaff.grants(
      {
        tenantId: user.tenantId,
        userId: user.userId,
        email: user.email,
        emailVerified: user.emailVerified,
        role: user.globalRole,
        jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      },
      { schoolId, sectionId: ids.sectionId, courseId: ids.courseId, route: `${context.getClass().name}.${context.getHandler().name}` },
    );
    // The services bind a granted write to the classroom's own students.
    if (granted) request.sectionStaffGrant = ids.sectionId;
    return granted;
  }

  /**
   * R4B-8 — 409 when the school is archived. Known state is reused for a
   * minute; otherwise identity's permission check answers it. A failed check
   * lets the write through: the caller is already authorized, and this gate
   * must not make every write depend on identity being reachable.
   */
  private async assertSchoolNotArchived(
    userId: string,
    permission: RequiredPermission,
    schoolId: string,
    httpContext: { tenantId: string; userId: string; jwtToken: string; userRole: string },
  ): Promise<void> {
    const key = `${httpContext.tenantId}:${schoolId}`;
    const known = this.schoolArchivedCache.get(key);
    if (known && Date.now() - known.cachedAt < SCHOOL_ARCHIVED_TTL_MS) {
      if (known.archived) throw schoolArchivedError();
      return;
    }
    const result = await this.identityClient.checkPermission(userId, permission.resource, permission.action, schoolId, httpContext);
    const archived = archivedStateOf(result);
    if (archived === undefined) {
      this.logger.warn(`archived-school check unavailable for ${permission.resource}:${permission.action}; write allowed`);
      return;
    }
    this.rememberSchoolArchived(httpContext.tenantId, schoolId, archived);
    if (archived) throw schoolArchivedError();
  }

  private rememberSchoolArchived(tenantId: string, schoolId: string, archived: boolean): void {
    if (this.schoolArchivedCache.size >= SCHOOL_ARCHIVED_CACHE_MAX_SIZE) {
      const firstKey = this.schoolArchivedCache.keys().next().value;
      if (firstKey) this.schoolArchivedCache.delete(firstKey);
    }
    this.schoolArchivedCache.set(`${tenantId}:${schoolId}`, { archived, cachedAt: Date.now() });
  }

  /** Cache a permission decision with LRU eviction */
  private cachePermissionDecision(key: string, allowed: boolean): void {
    // Evict oldest entries if at capacity
    if (this.permissionCache.size >= PERMISSION_CACHE_MAX_SIZE) {
      const firstKey = this.permissionCache.keys().next().value;
      if (firstKey) this.permissionCache.delete(firstKey);
    }
    this.permissionCache.set(key, { allowed, cachedAt: Date.now() });
  }

  /**
   * Collects every present schoolId across params, query, and body. Rejects
   * non-string/array inputs (e.g. repeated query params) and rejects any
   * disagreement between sources to prevent cross-school IDOR writes (B1).
   */
  private extractConsistentSchoolId(
    request: { method?: string; params?: Record<string, unknown>; query?: Record<string, unknown>; body?: Record<string, unknown> },
    schoolIdParam: string,
  ): string | undefined {
    // A read's handler takes the school from the route or the query, so the body never names it.
    const rawValues = [
      request.params?.[schoolIdParam],
      request.query?.[schoolIdParam],
      ...(BODYLESS_METHODS.has(String(request.method ?? '').toUpperCase()) ? [] : [request.body?.[schoolIdParam]]),
    ];
    const distinct = new Set<string>();
    for (const raw of rawValues) {
      if (raw === undefined || raw === null || raw === '') continue;
      if (typeof raw !== 'string') {
        throw new BadRequestException({
          code: 'INVALID_SCHOOL_ID',
          errorCode: 'INVALID_SCHOOL_ID',
          message: `Invalid ${schoolIdParam}: expected a single string value.`,
        });
      }
      distinct.add(raw);
    }
    if (distinct.size > 1) {
      throw new BadRequestException({
        code: 'SCHOOL_ID_MISMATCH',
        errorCode: 'SCHOOL_ID_MISMATCH',
        message: `Conflicting ${schoolIdParam} values across request path, query, and body.`,
      });
    }
    return distinct.size === 1 ? [...distinct][0] : undefined;
  }
}

