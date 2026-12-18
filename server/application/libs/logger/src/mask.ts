/**
 * CORE-5.B16 (GP-11) — an email as a log line may carry it: the domain only.
 * A guardian's or user's address never goes to the logs in clear.
 */
export function maskEmail(email: string | undefined | null): string {
  if (!email) return '[none]';
  const at = email.indexOf('@');
  return at <= 0 ? '***' : `***${email.slice(at)}`;
}

/** Path segments that follow these are secrets (the calendar feed token is its only credential). */
const SECRET_AFTER = /(\/(?:calendar-feeds|public-inquiries)\/)[^/]+/g;

/** A request URL as a log line may carry it: no query string, path secrets masked. */
export function safeRequestPath(url: string): string {
  const end = url.search(/[?#]/);
  const path = end === -1 ? url : url.slice(0, end);
  return path.replace(SECRET_AFTER, '$1***');
}
