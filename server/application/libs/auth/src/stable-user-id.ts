/**
 * #1785 — the user id the services key rows by. Cognito's `sub` changes when a
 * user moves to another user pool (pool per tenant), so a user carries
 * `custom:edforgeUserId`, set once by admin APIs to their first `sub`. A token
 * without it falls back to `sub`, which is the same value for every user
 * created before the move.
 */
export const STABLE_USER_ID_CLAIM = 'custom:edforgeUserId';

export function stableUserId(claims: { sub?: unknown; [STABLE_USER_ID_CLAIM]?: unknown }): string | undefined {
  const stable = claims[STABLE_USER_ID_CLAIM];
  if (typeof stable === 'string' && stable.trim()) return stable.trim();
  return typeof claims.sub === 'string' && claims.sub ? claims.sub : undefined;
}
