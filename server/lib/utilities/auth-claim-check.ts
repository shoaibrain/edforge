/** The services' `AUTH_CLAIM_CHECK` modes (libs/auth jwt.strategy.ts). */
export type AuthClaimCheck = 'off' | 'warn' | 'enforce';

/**
 * CORE-10.B07 (SEC-12) — `CDK_PARAM_AUTH_CLAIM_CHECK`, the tenant-group claim
 * check every service function runs. Unset leaves the services at their
 * default (`off`).
 */
export function parseAuthClaimCheck(raw: string | undefined): AuthClaimCheck | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const mode = raw.trim().toLowerCase();
  if (mode !== 'off' && mode !== 'warn' && mode !== 'enforce') {
    throw new Error(`CDK_PARAM_AUTH_CLAIM_CHECK must be off, warn or enforce (got ${raw})`);
  }
  return mode;
}
