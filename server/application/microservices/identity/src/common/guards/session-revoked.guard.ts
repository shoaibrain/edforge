import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { isPublicRoute, SessionRevocationGate, sessionIdForOrigin, type RevocationClaims, type SessionRevocationStore } from '@app/auth';
import { DynamoDBClientService } from '../services/dynamodb-client.service';
import { Session } from '../entities/session.entity';
import { EntityKeyBuilder } from '../entities/base.entity';

/**
 * Session-revocation gate (SR.2; the shared gate since CORE-9.B02).
 *
 * A request whose session row was flipped to `revoked` (revokeSession,
 * revokeAllSessions, revokeAccess) is 401'd on its NEXT identity request,
 * before the access token expires. The row of the authentication (its
 * origin_jti, CORE-8.B08) covers every refreshed token; without one, the
 * row for this exact access token (GSI2) is checked. Untracked tokens pass,
 * and a failed lookup passes (`SessionRevocationGate`).
 *
 * Registered as an APP_GUARD, so it runs before the per-controller
 * JwtAuthGuard and self-extracts the caller from the bearer.
 */
export class IdentitySessionStore implements SessionRevocationStore {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async isRevoked(c: RevocationClaims): Promise<boolean> {
    const client = await this.dynamoDBClient.getClient(c.tenantId, c.bearer);
    const origin = c.originJti
      ? await this.dynamoDBClient.getItem<Session>(client, c.tenantId, EntityKeyBuilder.session(sessionIdForOrigin(c.userId, c.originJti)))
      : null;
    if (origin) return origin.status === 'revoked';
    const result = await this.dynamoDBClient.queryGSI<Session>(
      client, 'GSI2', `TOKEN#${c.tokenHash}`, undefined, 'eq', 'userId = :userId', { ':userId': c.userId },
    );
    return result.items.some((s) => s.status === 'revoked');
  }
}

@Injectable()
export class SessionRevokedGuard implements CanActivate {
  private readonly gate: SessionRevocationGate;

  constructor(dynamoDBClient: DynamoDBClientService) {
    this.gate = new SessionRevocationGate(new IdentitySessionStore(dynamoDBClient), { name: SessionRevokedGuard.name });
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(context)) return true;
    const request = context.switchToHttp().getRequest();
    await this.gate.check((request.headers?.authorization || '').replace(/^Bearer\s+/i, ''));
    return true;
  }
}
