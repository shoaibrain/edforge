/**
 * CORE-5.B16 (GP-11) — an email as a log line may carry it: the domain only.
 * A guardian's or user's address never goes to the logs in clear.
 */
export function maskEmail(email: string | undefined | null): string {
  if (!email) return '[none]';
  const at = email.indexOf('@');
  return at <= 0 ? '***' : `***${email.slice(at)}`;
}
