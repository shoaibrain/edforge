/** CORE-13.B08 (DATA-13) — the one stored form of an email address: trimmed and lower-cased. */
export function normaliseEmail(email: string): string;
export function normaliseEmail(email: string | undefined | null): string | undefined;
export function normaliseEmail(email: string | undefined | null): string | undefined {
  const value = email?.trim().toLowerCase();
  return value || undefined;
}

/**
 * The `.invalid` top-level domain (RFC 2606) can never receive mail; imports
 * use it for placeholder addresses (`…@pending.edforge.invalid`). A login or
 * an invitation for one would put a username in Cognito that nobody can ever
 * sign in with. `.test` and `example.*` are not refused: the smoke suites
 * create accounts with them on purpose.
 */
const UNDELIVERABLE_TLDS = ['invalid'];

/** Whether `email` is at a placeholder domain (`.invalid`); a malformed value is not a placeholder. */
export function isPlaceholderEmail(email: string | undefined | null): boolean {
  const value = normaliseEmail(email) ?? '';
  const domain = value.slice(value.lastIndexOf('@') + 1);
  return value.includes('@') && UNDELIVERABLE_TLDS.includes(domain.slice(domain.lastIndexOf('.') + 1));
}

/** Whether mail sent to `email` could reach anyone: false for a malformed address or a placeholder domain. */
export function isDeliverableEmail(email: string | undefined | null): boolean {
  const value = normaliseEmail(email);
  const at = value?.lastIndexOf('@') ?? -1;
  return !!value && at > 0 && at < value.length - 1 && !isPlaceholderEmail(value);
}
