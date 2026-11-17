import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SessionRevocationGate, sessionIdForOrigin, type RevocationClaims, type SessionRevocationStore } from '@app/auth';
import { flag } from '@app/common-utils';
import { tenantDocumentClient } from '../services/dynamodb-client.service';

/**
 * CORE-9.B02 (SEC-10) — finance refuses a request whose identity session was
 * revoked, so removing access is not left to token expiry. It reads the
 * authentication's SESSION row (origin_jti, CORE-8.B08) through the
 * caller's tenant-tagged session, which already holds `dynamodb:Query` on
 * the identity table limited by `dynamodb:LeadingKeys` to that tenant
 * (`applyFinanceDirectReadGrant`); a Query on the exact key is the read.
 * A token without origin_jti has no row to read and passes. Behind the
 * finance flag `sessionRevoke` (default off).
 */
export class IdentitySessionReader implements SessionRevocationStore {
  constructor(
    private readonly clientFor: (tenantId: string, jwtToken: string) => Promise<DynamoDBDocumentClient> = tenantDocumentClient,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async isRevoked(c: RevocationClaims): Promise<boolean> {
    if (!c.originJti) return false;
    const client = await this.clientFor(c.tenantId, c.bearer);
    const out = await client.send(new QueryCommand({
      TableName: this.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      KeyConditionExpression: 'tenantId = :t AND entityKey = :k',
      ExpressionAttributeValues: { ':t': c.tenantId, ':k': `SESSION#${sessionIdForOrigin(c.userId, c.originJti)}` },
      ProjectionExpression: '#status',
      ExpressionAttributeNames: { '#status': 'status' },
    }));
    return out.Items?.[0]?.status === 'revoked';
  }
}

@Injectable()
export class RevokedSessionGuard implements CanActivate {
  private readonly gate = new SessionRevocationGate(new IdentitySessionReader(), {
    name: RevokedSessionGuard.name,
    enabled: async () => (await flag('finance', 'sessionRevoke')) === 'on',
  });

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    await this.gate.check((request.headers?.authorization || '').replace(/^Bearer\s+/i, ''));
    return true;
  }
}
