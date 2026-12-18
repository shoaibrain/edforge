import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { isPublicRoute, PlanGate, PlatformPlanReader } from '@app/auth';
import { DynamoDBClientService } from '../services/dynamodb-client.service';

/**
 * #1958 — the shared plan check (`PlanGate`, libs/auth) for this service: a
 * tenant whose plan is read-only or suspended is refused with 403 and a code,
 * fee payments and receipts staying open when read-only. It reads the tenant's
 * plan row from the platform table through the caller's tenant-vended session
 * (`applyPlatformPlanReadGrant`). No plan row, an unknown state or a failed
 * read passes. Registered as an APP_GUARD after the revoked-session guard.
 */
@Injectable()
export class PlanGuard implements CanActivate {
  private readonly gate: PlanGate;

  constructor(dynamoDBClient: DynamoDBClientService) {
    this.gate = new PlanGate(new PlatformPlanReader((tenantId, bearer) => dynamoDBClient.getClient(tenantId, bearer)), { name: PlanGuard.name });
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(context)) return true;
    const request = context.switchToHttp().getRequest();
    await this.gate.check((request.headers?.authorization || '').replace(/^Bearer\s+/i, ''), request.method, request.path ?? request.url ?? '');
    return true;
  }
}
