import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { accessLockKey, isPublicRoute, ReadOnlyAccessGate, type AccessLockStore, type RevocationClaims } from '@app/auth';

/**
 * Reads the caller's lock row in the identity table with the task role, which
 * already holds `dynamodb:GetItem` there (the archetype and session readers).
 */
export class IdentityAccessLockReader implements AccessLockStore {
  private doc?: DynamoDBDocumentClient;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async isReadOnly(c: RevocationClaims): Promise<boolean> {
    this.doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: this.env.AWS_REGION, maxAttempts: 2 }));
    const out = await this.doc.send(new GetCommand({
      TableName: this.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      Key: { tenantId: c.tenantId, entityKey: accessLockKey(c.userId) },
      ProjectionExpression: '#mode',
      ExpressionAttributeNames: { '#mode': 'mode' },
    }));
    return out.Item?.mode === 'read-only';
  }
}

/** One gate per process, so the guard's lock read is reused by `reviewLocked`. */
const gate = new ReadOnlyAccessGate(new IdentityAccessLockReader(), { name: 'ReadOnlyAccessGuard', service: 'academics' });

/** #2395 — true when the caller is a review account (or its lock can't be read). */
export const reviewLocked = (jwt: string): Promise<boolean> => gate.isLocked(jwt);

/** #2395 — refuses every write of a read-only account and audits its reads (`ReadOnlyAccessGate`). */
@Injectable()
export class ReadOnlyAccessGuard implements CanActivate {
  private readonly gate = gate;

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
