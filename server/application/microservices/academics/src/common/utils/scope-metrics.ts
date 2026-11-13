/**
 * Count each scope resolved by email instead of by the caller's user id
 * (FIN-H.4), so production shows how many records still lack an id link.
 * CloudWatch embedded metric format: one log line, no extra IAM.
 */
export const ACADEMICS_METRIC_NAMESPACE = 'EdForge/Academics';
export const SCOPE_EMAIL_FALLBACK_METRIC = 'ScopeEmailFallback';

export type ScopeFallbackKind = 'teacher' | 'student';
/**
 * `used`: a scope came from the email match (no id link).
 * `used_after_lookup_failure`: the same, but only because the id-link lookup failed.
 * `refused_unverified`: an email match was refused because the email is unverified.
 * `refused_disabled`: an email match was refused because the fallback is switched off.
 */
export type ScopeFallbackOutcome = 'used' | 'used_after_lookup_failure' | 'refused_unverified' | 'refused_disabled';

/** SCOPE_EMAIL_FALLBACK=off switches the email fallbacks off; anything else leaves them on. */
export const scopeEmailFallbackEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  (env.SCOPE_EMAIL_FALLBACK ?? '').toLowerCase() !== 'off';

export function scopeEmailFallbackEmf(kind: ScopeFallbackKind, at = Date.now(), outcome: ScopeFallbackOutcome = 'used'): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        {
          Namespace: ACADEMICS_METRIC_NAMESPACE,
          Dimensions: [['Kind'], ['Kind', 'Outcome']],
          Metrics: [{ Name: SCOPE_EMAIL_FALLBACK_METRIC, Unit: 'Count' }],
        },
      ],
    },
    Kind: kind,
    Outcome: outcome,
    [SCOPE_EMAIL_FALLBACK_METRIC]: 1,
  });
}

export function recordScopeEmailFallback(
  kind: ScopeFallbackKind,
  outcome: ScopeFallbackOutcome = 'used',
  writeLine: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): void {
  try {
    writeLine(scopeEmailFallbackEmf(kind, Date.now(), outcome));
  } catch {
    // A metric must never fail the request.
  }
}
