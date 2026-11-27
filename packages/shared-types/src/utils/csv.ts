/**
 * One CSV cell (RFC 4180 quoting). Text a spreadsheet would run as a formula
 * (a leading `=`, `+`, `-`, `@`, tab or carriage return) is prefixed with an
 * apostrophe so it opens as text. Numbers and booleans are written as they are.
 */
export function csvCell(v: unknown): string {
  const raw = v === undefined || v === null ? '' : String(v);
  const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
