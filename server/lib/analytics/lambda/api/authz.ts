/**
 * S1.T4 — authz helpers. Pure functions, no framework.
 */

import type { JwtClaims } from './jwt-claims';

export class ForbiddenError extends Error {
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/** FIN-H.4: the allowlist names Cognito user ids (`sub`), not emails. */
export function isSystemAdmin(claims: JwtClaims): boolean {
  const allow = (process.env.SYSTEM_ADMIN_USER_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return Boolean(claims.userId) && allow.includes(claims.userId);
}

/** Tenant usage (series, adoption report, CSV export): the tenant's own admin, or a system admin. */
export function requireOwnTenantOrSystemAdmin(
  claims: JwtClaims,
  pathTenantId: string,
): void {
  if (isSystemAdmin(claims)) return;
  if (claims.tenantId !== pathTenantId) {
    throw new ForbiddenError('Cannot read analytics for a different tenant');
  }
  if (claims.globalRole !== 'TenantAdmin') {
    throw new ForbiddenError('TenantAdmin required');
  }
}

export function requireSystemAdmin(claims: JwtClaims): void {
  if (!isSystemAdmin(claims)) {
    throw new ForbiddenError('SystemAdmin required');
  }
}
