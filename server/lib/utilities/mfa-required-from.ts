export function parseMfaRequiredFrom(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = raw.trim();
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`CDK_PARAM_TENANT_ADMIN_MFA_REQUIRED_FROM must be a date as YYYY-MM-DD (got ${raw})`);
  }
  return value;
}
