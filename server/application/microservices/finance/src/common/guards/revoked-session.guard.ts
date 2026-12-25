import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { isPublicRoute, SessionRevocationGate, sessionIdForOrigin, signedInBeforeAccessEnded, userRowKey, type RevocationClaims, type SessionRevocationStore } from '@app/auth';
import { tenantDocumentClient } from '../services/dynamodb-client.service';

/**
 * CORE-9.B02 (SEC-10) — finance refuses a request whose identity session was
 * revoked, so removing access is not left to token expiry. It reads the
 * authentication's SESSION row (origin_jti, CORE-8.B08) through the
 * caller's tenant-tagged session, which already holds `dynamodb:Query` on
 * the identity table limited by `dynamodb:LeadingKeys` to that tenant
 * (`applyFinanceDirectReadGrant`); a Query on the exact key is the read.
 * It also reads the person's `accessEndedAt`, which needs no registered session.
 */
export class IdentitySessionReader implements SessionRevocationStore {
  constructor(
    private readonly clientFor: (tenantId: string, jwtToken: string) => Promise<DynamoDBDocumentClient> = tenantDocumentClient,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async isRevoked(c: RevocationClaims): Promise<boolean> {
    const client = await this.clientFor(c.tenantId, c.bearer);
    const row = async (entityKey: string, projection: string, names?: Record<string, string>) => {
      const out = await client.send(new QueryCommand({
        TableName: this.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
        KeyConditionExpression: 'tenantId = :t AND entityKey = :k',
        ExpressionAttributeValues: { ':t': c.tenantId, ':k': entityKey },
        ProjectionExpression: projection,
        ExpressionAttributeNames: names,
      }));
      return out.Items?.[0];
    };
    if (c.originJti) {
      const session = await row(`SESSION#${sessionIdForOrigin(c.userId, c.originJti)}`, '#status', { '#status': 'status' });
      if (session?.status === 'revoked') return true;
    }
    return signedInBeforeAccessEnded(c, await row(userRowKey(c.userId), 'accessEndedAt'));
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
