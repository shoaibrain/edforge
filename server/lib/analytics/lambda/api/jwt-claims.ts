/**
 * Caller claims for the analytics API Lambda, read from the shared API
 * Gateway authorizer's context (`event.requestContext.authorizer`).
 *
 * The authorizer verifies the token (signature, expiry, issuer, audience)
 * and passes the verified claims as context keys: `sub`, `tenantId`,
 * `email`, `userRole`, `tenantTier`, plus `issuerTrusted`, which is 'true'
 * only when the token's issuer and audience are in the trusted set. Requests
 * without it are refused. The raw Authorization header is not decoded here.
 */

export interface JwtClaims {
  userId: string;       // authorizer context `sub`
  tenantId: string;     // authorizer context `tenantId`
  email: string;        // authorizer context `email`
  globalRole: string;   // authorizer context `userRole`
  tenantTier: string;   // authorizer context `tenantTier`
}

export class AuthorizationError extends Error {
  readonly statusCode = 401;
  constructor(message: string) {
    super(message);
    this.name = 'AuthorizationError';
  }
}

type AuthorizerContext = Record<string, unknown> | null | undefined;

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

export function claimsFromAuthorizer(authorizer: AuthorizerContext): JwtClaims {
  if (!authorizer || typeof authorizer !== 'object') {
    throw new AuthorizationError('Missing authorizer context');
  }
  if (authorizer.issuerTrusted !== 'true') {
    throw new AuthorizationError('Token issuer is not trusted');
  }
  const userId = str(authorizer.sub) || str(authorizer.principalId);
  const tenantId = str(authorizer.tenantId);
  if (!userId) throw new AuthorizationError('Authorizer context missing sub');
  if (!tenantId) throw new AuthorizationError('Authorizer context missing tenantId');
  return {
    userId,
    tenantId,
    email: str(authorizer.email),
    globalRole: str(authorizer.userRole) || 'TenantUser',
    tenantTier: str(authorizer.tenantTier) || 'BASIC',
  };
}
