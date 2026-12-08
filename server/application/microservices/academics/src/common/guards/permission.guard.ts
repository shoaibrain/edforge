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
  Injectable,
  Optional,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  BadRequestException,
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
import { SectionStaffAuthorityService } from '../services/section-staff-authority.service';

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
  /** Set when the section-staff grant let the request through (ACAD-4.B01). */
  sectionStaffGrant?: string;
}

const PERMISSION_CACHE_TTL_MS = parseInt(process.env.PERMISSION_CACHE_TTL_MS || '300000', 10); // 5 min default
const PERMISSION_CACHE_MAX_SIZE = 10_000;

@Injectable()
export class PermissionGuard implements CanActivate {
  private readonly logger = new Logger(PermissionGuard.name);
  private readonly auditLogger = new AuditLoggerService('academics-service');

  /** In-memory LRU permission decision cache */
  private readonly permissionCache = new Map<string, PermissionCacheEntry>();

  constructor(
    private readonly reflector: Reflector,
    private readonly identityClient: IdentityClientService,
    @Optional() private readonly sectionStaff?: SectionStaffAuthorityService,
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
    const schoolId = this.extractConsistentSchoolId(request, schoolIdParam);

    // TenantAdmin bypasses all permission checks
    if (user.globalRole === 'TenantAdmin') {
      this.logger.debug(
        `ALLOW: TenantAdmin bypass — userId=${user.userId} ${permission.resource}:${permission.action} ${request.method} ${request.path}`,
      );
      return true;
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
        if (await this.sectionStaffGrants(context, request, schoolId)) return true;
        throw new ForbiddenException(
          `Permission denied: ${permission.resource}:${permission.action}`,
        );
      }
      return true;
    }

    // Build HTTP request context for identity service call
    const httpContext = {
      tenantId: user.tenantId,
      userId: user.userId,
      jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
      userRole: user.globalRole,
    };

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

    // Cache the decision
    this.cachePermissionDecision(cacheKey, result.allowed);

    if (!result.allowed) {
      if (await this.sectionStaffGrants(context, request, schoolId)) return true;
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
    request: { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: Record<string, unknown> },
    schoolIdParam: string,
  ): string | undefined {
    const rawValues = [
      request.params?.[schoolIdParam],
      request.query?.[schoolIdParam],
      request.body?.[schoolIdParam],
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

