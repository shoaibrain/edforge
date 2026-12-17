/**
 * #1936 (C5.1–C5.3) — library rules and keys, with no framework imports.
 *
 * Rows sit in the tenant's own partition of the academics table; no index:
 * - `LIBRARY_SETTINGS#{schoolId}`: loan days, grace days, fine per late day, loan limit;
 * - `LIBRARY_TITLE#{schoolId}#{titleId}`: a catalogue entry;
 * - `LIBRARY_COPY#{schoolId}#{titleId}#{copyId}`: one physical copy (listed under its title);
 * - `LIBRARY_BARCODE#{schoolId}#{barcode}`: the copy a scanned barcode names (lookup and uniqueness);
 * - `LIBRARY_LOAN#{schoolId}#{loanId}`: one issue, kept after return as history;
 * - `LIBRARY_DUE#{schoolId}#{dueOn}#{loanId}`: present while the loan is open, so
 *   "overdue" is one key range read (`< LIBRARY_DUE#{schoolId}#{today}`);
 * - `LIBRARY_BORROWER#{schoolId}#{borrowerId}#{loanId}`: present while open, for a borrower's list;
 * - `LIBRARY_HOLDS#{schoolId}#{borrowerId}`: the borrower's open-loan count, raised under a
 *   condition so two desks at once cannot pass the loan limit;
 * - `LIBRARY_FINE#{schoolId}#{loanId}`: the late fine assessed at return (whole rupees),
 *   pending until the office puts it on a finance invoice as a `library` line or waives it;
 * - `LIBRARY_INVOICE_LINE#{schoolId}#{invoiceId}#{lineId}`: the finance invoice line a billed
 *   fine was matched to, so one line settles one fine.
 */

export const DEFAULT_LIBRARY_SETTINGS = { loanDays: 14, graceDays: 0, finePerDayNpr: 0, maxOpenLoans: 3, maxFineNpr: 0 } as const;
export type LibrarySettings = { loanDays: number; graceDays: number; finePerDayNpr: number; maxOpenLoans: number; maxFineNpr: number };

export const LibraryKeys = {
  settings: (schoolId: string) => `LIBRARY_SETTINGS#${schoolId}`,
  title: (schoolId: string, titleId: string) => `LIBRARY_TITLE#${schoolId}#${titleId}`,
  titlePrefix: (schoolId: string) => `LIBRARY_TITLE#${schoolId}#`,
  copy: (schoolId: string, titleId: string, copyId: string) => `LIBRARY_COPY#${schoolId}#${titleId}#${copyId}`,
  copyPrefix: (schoolId: string, titleId: string) => `LIBRARY_COPY#${schoolId}#${titleId}#`,
  barcode: (schoolId: string, barcode: string) => `LIBRARY_BARCODE#${schoolId}#${barcode}`,
  loan: (schoolId: string, loanId: string) => `LIBRARY_LOAN#${schoolId}#${loanId}`,
  due: (schoolId: string, dueOn: string, loanId: string) => `LIBRARY_DUE#${schoolId}#${dueOn}#${loanId}`,
  duePrefix: (schoolId: string) => `LIBRARY_DUE#${schoolId}#`,
  borrower: (schoolId: string, borrowerId: string, loanId: string) => `LIBRARY_BORROWER#${schoolId}#${borrowerId}#${loanId}`,
  borrowerPrefix: (schoolId: string, borrowerId: string) => `LIBRARY_BORROWER#${schoolId}#${borrowerId}#`,
  holds: (schoolId: string, borrowerId: string) => `LIBRARY_HOLDS#${schoolId}#${borrowerId}`,
  invoiceLine: (schoolId: string, invoiceId: string, lineId: string) => `LIBRARY_INVOICE_LINE#${schoolId}#${invoiceId}#${lineId}`,
  fine: (schoolId: string, loanId: string) => `LIBRARY_FINE#${schoolId}#${loanId}`,
  finePrefix: (schoolId: string) => `LIBRARY_FINE#${schoolId}#`,
};

/** A scanned or typed barcode: trimmed and upper-cased; letters, digits and `-` only, 1–64 long. */
export function normaliseBarcode(raw: string): string {
  const code = (raw ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{1,64}$/.test(code)) throw new Error('A barcode is 1 to 64 letters, digits or dashes');
  return code;
}

/** ISBN-10 or ISBN-13 with a valid check digit, hyphens and spaces removed; null when it is not one. */
export function normaliseIsbn(raw: string | undefined): string | null {
  const s = (raw ?? '').replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    const sum = [...s].reduce((n, c, i) => n + (c === 'X' ? 10 : Number(c)) * (10 - i), 0);
    return sum % 11 === 0 ? s : null;
  }
  if (/^\d{13}$/.test(s)) {
    const sum = [...s].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0);
    return sum % 10 === 0 ? s : null;
  }
  return null;
}

export function addDaysIso(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * The late fine at return, whole rupees: days after the due date beyond the
 * grace days, times the rate, capped at `maxFineNpr` when that is above 0.
 * Returning on the due date, or within grace, costs nothing.
 */
export function lateFine(dueOn: string, returnedOn: string, s: Pick<LibrarySettings, 'graceDays' | 'finePerDayNpr' | 'maxFineNpr'>): { daysLate: number; chargeableDays: number; amountNpr: number } {
  const daysLate = Math.max(0, daysBetween(dueOn, returnedOn));
  const chargeableDays = Math.max(0, daysLate - s.graceDays);
  const raw = chargeableDays * s.finePerDayNpr;
  return { daysLate, chargeableDays, amountNpr: s.maxFineNpr > 0 ? Math.min(raw, s.maxFineNpr) : raw };
}
