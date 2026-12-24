import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { accessLockKey, isPublicRoute, ReadOnlyAccessGate, type AccessLockStore, type RevocationClaims } from '@app/auth';
import { DynamoDBClientService } from '../services/dynamodb-client.service';

/** Reads the caller's own lock row with the caller's tenant-vended session. */
export class IdentityAccessLockStore implements AccessLockStore {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async isReadOnly(c: RevocationClaims): Promise<boolean> {
    const client = await this.dynamoDBClient.getClient(c.tenantId, c.bearer);
    const lock = await this.dynamoDBClient.getItem<{ mode?: string }>(client, c.tenantId, accessLockKey(c.userId));
    return lock?.mode === 'read-only';
  }
}

/** #2395 — refuses every write of a read-only account and audits its reads (`ReadOnlyAccessGate`). */
@Injectable()
export class ReadOnlyAccessGuard implements CanActivate {
  private readonly gate: ReadOnlyAccessGate;

  constructor(dynamoDBClient: DynamoDBClientService) {
    this.gate = new ReadOnlyAccessGate(new IdentityAccessLockStore(dynamoDBClient), { name: ReadOnlyAccessGuard.name, service: 'identity' });
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(context)) return true;
    const request = context.switchToHttp().getRequest();
    await this.gate.check(
      (request.headers?.authorization || '').replace(/^Bearer\s+/i, ''),
      request.method,
      request.path ?? request.url ?? '',
      request.route?.path,
    );
    return true;
  }
}
