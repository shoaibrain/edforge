import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { accessLockKey, isPublicRoute, ReadOnlyAccessGate, type AccessLockStore, type RevocationClaims } from '@app/auth';
import { tenantDocumentClient } from '../services/dynamodb-client.service';

/**
 * Reads the caller's lock row through the caller's tenant-tagged session, which
 * holds `dynamodb:Query` on the identity table limited to that tenant
 * (`applyFinanceDirectReadGrant`); a Query on the exact key is the read.
 */
export class IdentityAccessLockReader implements AccessLockStore {
  constructor(
    private readonly clientFor: (tenantId: string, jwtToken: string) => Promise<DynamoDBDocumentClient> = tenantDocumentClient,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async isReadOnly(c: RevocationClaims): Promise<boolean> {
    const client = await this.clientFor(c.tenantId, c.bearer);
    const out = await client.send(new QueryCommand({
      TableName: this.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      KeyConditionExpression: 'tenantId = :t AND entityKey = :k',
      ExpressionAttributeValues: { ':t': c.tenantId, ':k': accessLockKey(c.userId) },
      ProjectionExpression: '#mode',
      ExpressionAttributeNames: { '#mode': 'mode' },
    }));
    return out.Items?.[0]?.mode === 'read-only';
  }
}

/** #2395 — refuses every write of a read-only account and audits its reads (`ReadOnlyAccessGate`). */
@Injectable()
export class ReadOnlyAccessGuard implements CanActivate {
  private readonly gate = new ReadOnlyAccessGate(new IdentityAccessLockReader(), { name: ReadOnlyAccessGuard.name, service: 'finance' });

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
