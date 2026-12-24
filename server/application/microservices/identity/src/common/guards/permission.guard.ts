import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesService } from '../../roles/roles.service';
import { DynamoDBClientService } from '../services/dynamodb-client.service';
import {
  PERMISSION_KEY,
  RequiredPermission,
} from '../decorators/require-permission.decorator';
import { SCHOOL_ARCHIVED, schoolArchivedError } from './school-archived';

/**
 * Guard that checks resource-level permissions via RolesService.checkPermission().
 * TenantAdmin bypasses all permission checks.
 * Requires @RequirePermission() decorator on the handler.
 */

const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
@Injectable()
export class PermissionGuard implements CanActivate {
  private readonly logger = new Logger(PermissionGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly rolesService: RolesService,
    private readonly dynamoDBClient: DynamoDBClientService,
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

    // TenantAdmin bypasses permission checks
    if (user.globalRole === 'TenantAdmin') {
      // For sensitive operations, verify DynamoDB globalRole matches JWT
      // This catches recently-demoted admins whose JWT hasn't expired yet
      if (permission.verifyDynamoRole) {
        const systemClient = this.dynamoDBClient.getSystemClient();
        const dbUser = await this.dynamoDBClient.getItem<{ globalRole: string }>(
          systemClient,
          user.tenantId,
          `USER#${user.userId}`
        );
        if (!dbUser || dbUser.globalRole !== 'TenantAdmin') {
          throw new ForbiddenException('Role has been changed. Please re-authenticate.');
        }
      }
      return true;
    }

    const requestContext = {
      tenantId: user.tenantId,
      userId: user.userId,
      globalRole: user.globalRole,
      email: user.email,
      jwtToken: request.headers?.authorization?.replace('Bearer ', '') || '',
    };

    const candidates = [{ resource: permission.resource, action: permission.action }, ...(permission.alternatives ?? [])];

    if (!schoolId) {
      if (permission.allowAnySchool) {
        let anyCheck: { allowed: boolean; reason?: string } = { allowed: false };
        for (const c of candidates) {
          anyCheck = await this.rolesService.checkPermissionAnySchool(c.resource, c.action as any, requestContext);
          if (anyCheck.allowed) return true;
        }
        this.logger.warn(
          `Permission denied: user ${user.userId} lacks ${permission.resource}:${permission.action} at any active school`,
        );
        throw new ForbiddenException(anyCheck.reason || 'Active school role with required permission is required');
      }
      throw new ForbiddenException('School context required for this operation');
    }

    let result: { allowed: boolean; reason?: string } = { allowed: false };
    for (const c of candidates) {
      result = await this.rolesService.checkPermission(
        { resource: c.resource, action: c.action as any, schoolId },
        requestContext,
      );
      if (result.allowed || result.reason === SCHOOL_ARCHIVED) break;
    }

    if (!result.allowed) {
      if (result.reason === SCHOOL_ARCHIVED) throw schoolArchivedError();
      this.logger.warn(
        `Permission denied: user ${user.userId} for ${permission.resource}:${permission.action} ` +
        `at school ${schoolId} — ${result.reason}`,
      );
      throw new ForbiddenException(result.reason || 'Permission denied');
    }

    return true;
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

