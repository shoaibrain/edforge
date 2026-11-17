import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { SessionRevocationGate, sessionIdForOrigin, type RevocationClaims, type SessionRevocationStore } from '@app/auth';
import { flag } from '@app/common-utils';

/**
 * CORE-9.B02 (SEC-10) — academics refuses a request whose identity session
 * was revoked (suspend, deactivate, delete, role change, termination), so
 * removing access is not left to token expiry. It reads the authentication's
 * SESSION row (origin_jti, CORE-8.B08) in the identity table with the task
 * role, which already holds `dynamodb:GetItem` on that table (the archetype
 * reader's grant). A token without origin_jti has no row to read and passes.
 * Behind the academics flag `sessionRevoke` (default off).
 */
export class IdentitySessionReader implements SessionRevocationStore {
  private doc?: DynamoDBDocumentClient;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async isRevoked(c: RevocationClaims): Promise<boolean> {
    if (!c.originJti) return false;
    this.doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: this.env.AWS_REGION, maxAttempts: 2 }));
    const out = await this.doc.send(new GetCommand({
      TableName: this.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      Key: { tenantId: c.tenantId, entityKey: `SESSION#${sessionIdForOrigin(c.userId, c.originJti)}` },
      ProjectionExpression: '#status',
      ExpressionAttributeNames: { '#status': 'status' },
    }));
    return out.Item?.status === 'revoked';
  }
}

@Injectable()
export class RevokedSessionGuard implements CanActivate {
  private readonly gate = new SessionRevocationGate(new IdentitySessionReader(), {
    name: RevokedSessionGuard.name,
    enabled: async () => (await flag('academics', 'sessionRevoke')) === 'on',
  });

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    await this.gate.check((request.headers?.authorization || '').replace(/^Bearer\s+/i, ''));
    return true;
  }
}
