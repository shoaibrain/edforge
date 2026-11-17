/** CORE-13.B08 (DATA-13) — the one stored form of an email address: trimmed and lower-cased. */
export function normaliseEmail(email: string): string;
export function normaliseEmail(email: string | undefined | null): string | undefined;
export function normaliseEmail(email: string | undefined | null): string | undefined {
  const value = email?.trim().toLowerCase();
  return value || undefined;
}
