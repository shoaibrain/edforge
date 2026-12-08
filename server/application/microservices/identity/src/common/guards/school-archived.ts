import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { from, Observable, switchMap } from 'rxjs';
import { DynamoDBClientService } from '../services/dynamodb-client.service';
import { EntityKeyBuilder } from '../entities/base.entity';

/** R4B-8 — the refusal code for a write to an archived school (409). */
export const SCHOOL_ARCHIVED = 'SCHOOL_ARCHIVED';

export function schoolArchivedError(): ConflictException {
  return new ConflictException({
    code: SCHOOL_ARCHIVED,
    errorCode: SCHOOL_ARCHIVED,
    message: 'This school is archived and read-only. A TenantAdmin can unarchive it.',
  });
}

/** Permission actions that only read; every other action is a write an archived school refuses. */
const READ_ACTIONS = new Set(['view', 'export']);

export function isReadAction(action: string): boolean {
  return READ_ACTIONS.has(action);
}

export const ALLOW_ARCHIVED_SCHOOL_KEY = 'allowArchivedSchool';

/** A non-GET route that an archived school still accepts: a read sent as POST, or the unarchive itself. */
export const AllowArchivedSchool = () => SetMetadata(ALLOW_ARCHIVED_SCHOOL_KEY, true);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

interface ArchivedCheckRequest {
  method: string;
  user?: { tenantId?: string };
  headers?: { authorization?: string };
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
}

/**
 * R4B-8 — every identity write that names a school (`schoolId` in the path,
 * query or body) is refused with 409 `SCHOOL_ARCHIVED` while that school is
 * archived, for every caller including TenantAdmin. Registered as an
 * APP_INTERCEPTOR, so it runs after the route's guards (the caller is
 * authenticated and authorized) and before the handler. One GetItem per
 * school-scoped write; a failed lookup lets the write through, as the write
 * itself would then meet the same fault.
 */
@Injectable()
export class SchoolArchivedInterceptor implements NestInterceptor {
  private readonly logger = new Logger(SchoolArchivedInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly dynamoDBClient: DynamoDBClientService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<ArchivedCheckRequest>();
    if (SAFE_METHODS.has(request.method)) return next.handle();
    if (this.reflector.getAllAndOverride<boolean>(ALLOW_ARCHIVED_SCHOOL_KEY, [context.getHandler(), context.getClass()])) {
      return next.handle();
    }
    const tenantId = request.user?.tenantId;
    const schoolIds = namedSchoolIds(request);
    if (!tenantId || schoolIds.length === 0) return next.handle();
    const bearer = (request.headers?.authorization || '').replace(/^Bearer\s+/i, '');
    return from(this.assertWritable(tenantId, schoolIds, bearer)).pipe(switchMap(() => next.handle()));
  }

  private async assertWritable(tenantId: string, schoolIds: string[], bearer: string): Promise<void> {
    let archived = false;
    try {
      const client = await this.dynamoDBClient.getClient(tenantId, bearer);
      for (const schoolId of schoolIds) {
        const school = await this.dynamoDBClient.getItem<{ status?: string }>(client, tenantId, EntityKeyBuilder.school(schoolId));
        if (school?.status === 'archived') archived = true;
      }
    } catch (err) {
      this.logger.warn(`archived-school check skipped: lookup failed (${err instanceof Error ? err.name : 'unknown'})`);
      return;
    }
    if (archived) throw schoolArchivedError();
  }
}

function namedSchoolIds(request: ArchivedCheckRequest): string[] {
  const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : undefined;
  const values = [request.params?.schoolId, request.query?.schoolId, body?.schoolId];
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))];
}
