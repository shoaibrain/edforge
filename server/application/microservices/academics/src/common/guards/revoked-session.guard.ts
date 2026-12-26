import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { isPublicRoute, SessionRevocationGate, sessionIdForOrigin, signedInBeforeAccessEnded, userRowKey, type RevocationClaims, type SessionRevocationStore } from '@app/auth';

/**
 * CORE-9.B02 (SEC-10) — academics refuses a request whose identity session
 * was revoked (suspend, deactivate, delete, role change, termination), so
 * removing access is not left to token expiry. It reads the authentication's
 * SESSION row (origin_jti, CORE-8.B08) in the identity table with the task
 * role, which already holds `dynamodb:GetItem` on that table (the archetype
 * reader's grant). It also reads the person's `accessEndedAt`, which needs no registered session.
 */
export class IdentitySessionReader implements SessionRevocationStore {
  private doc?: DynamoDBDocumentClient;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async isRevoked(c: RevocationClaims): Promise<boolean> {
    if (c.originJti) {
      const session = await this.row(c.tenantId, `SESSION#${sessionIdForOrigin(c.userId, c.originJti)}`, '#status', { '#status': 'status' });
      if (session?.status === 'revoked') return true;
    }
    return signedInBeforeAccessEnded(c, await this.row(c.tenantId, userRowKey(c.userId), 'accessEndedAt'));
  }

  private async row(tenantId: string, entityKey: string, projection: string, names?: Record<string, string>) {
    this.doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: this.env.AWS_REGION, maxAttempts: 2 }));
    const out = await this.doc.send(new GetCommand({
      TableName: this.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      Key: { tenantId, entityKey },
      ProjectionExpression: projection,
      ExpressionAttributeNames: names,
    }));
    return out.Item;
  }
}

@Injectable()
export class RevokedSessionGuard implements CanActivate {
  private readonly gate = new SessionRevocationGate(new IdentitySessionReader(), {
    name: RevokedSessionGuard.name,
  });

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(context)) return true;
    const request = context.switchToHttp().getRequest();
    await this.gate.check((request.headers?.authorization || '').replace(/^Bearer\s+/i, ''));
    return true;
  }
}
