/**
 * CORE-9.B03 — `CDK_PARAM_TOKEN_VALIDITY_MINUTES`: unset or empty keeps
 * Cognito's default token lifetime; otherwise a whole number of minutes in
 * Cognito's range for access and ID tokens (5 minutes to 1 day).
 */
export function parseTokenValidityMinutes(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const minutes = Number(raw);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) {
    throw new Error(`CDK_PARAM_TOKEN_VALIDITY_MINUTES must be a whole number of minutes from 5 to 1440 (got ${raw})`);
  }
  return minutes;
}
