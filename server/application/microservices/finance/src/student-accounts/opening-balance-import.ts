import type { OpeningBalanceImportReasonCode, OpeningBalanceImportResultDto, OpeningBalanceImportRowDto } from '@aibrains/shared-types';

type Reason = OpeningBalanceImportRowDto['reasons'][number];

/** A row as the file check leaves it; a `new` row is still to be compared with its account. */
export interface CheckedBalanceRow extends OpeningBalanceImportRowDto {
  asOf?: string;
  note?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_AMOUNT = 10_000_000;

const text = (v: unknown) => String(v ?? '').trim();

/** A money cell as a sheet writes it (`1500`, `"1,500.50"`, `"Rs 200"`), in whole paisa, or undefined when it is not one. */
export function importAmount(value: unknown): number | undefined {
  if (typeof value === 'number') return validAmount(value);
  const cleaned = text(value).replace(/^(rs\.?|npr)\s*/i, '').replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return undefined;
  return validAmount(Number(cleaned));
}

function validAmount(n: number): number | undefined {
  if (!Number.isFinite(n) || n < 0 || n > MAX_AMOUNT) return undefined;
  const paisa = Math.round(n * 100);
  if (Math.abs(paisa - n * 100) > 1e-6) return undefined;
  return paisa / 100;
}

export const sameMoney = (a: number, b: number) => Math.round(a * 100) === Math.round(b * 100);

/**
 * Check each row of the file on its own: `skip` an empty row; `fix` a row
 * with no valid student id, amount, date or note, a future date, or a student
 * repeated from an earlier row; otherwise `new`, until the account decides
 * between new, update and unchanged.
 */
export function checkBalanceRows(rows: Array<Record<string, unknown>>, defaultAsOf: string, today: string): CheckedBalanceRow[] {
  const seen = new Map<string, number>();
  return rows.map((raw, i): CheckedBalanceRow => {
    const row = i + 1;
    const fix = (code: OpeningBalanceImportReasonCode, field: string, message: string, extra: Partial<Reason> = {}): CheckedBalanceRow =>
      ({ row, outcome: 'fix', reasons: [{ code, field, message, ...extra }] });
    if (Object.values(raw).every((v) => text(v) === '')) return { row, outcome: 'skip', reasons: [{ code: 'empty_row', message: 'The row is empty' }] };
    const studentId = text(raw.studentId);
    if (!UUID.test(studentId)) return fix('student_id_invalid', 'studentId', 'A student id from the roster is required');
    const amount = importAmount(raw.amount);
    if (amount === undefined) return { ...fix('amount_invalid', 'amount', `Amount must be 0 to ${MAX_AMOUNT} with at most two decimals; got "${text(raw.amount)}"`), studentId };
    const asOf = text(raw.asOf) || defaultAsOf;
    if (!DATE.test(asOf)) return { ...fix('as_of_invalid', 'asOf', 'The date must be YYYY-MM-DD'), studentId };
    if (asOf > today) return { ...fix('as_of_future', 'asOf', `The date must be on or before today (${today})`), studentId };
    const note = text(raw.note);
    if (note.length > 500) return { ...fix('note_too_long', 'note', 'The note must be at most 500 characters'), studentId };
    const earlier = seen.get(studentId.toLowerCase());
    if (earlier !== undefined) return { ...fix('repeated_in_file', 'studentId', `The same student as row ${earlier}`, { otherRow: earlier }), studentId };
    seen.set(studentId.toLowerCase(), row);
    return { row, outcome: 'new', reasons: [], studentId, amount, asOf, ...(note && { note }) };
  });
}

export function openingBalanceImportResult(rows: CheckedBalanceRow[], dryRun: boolean, written: number): OpeningBalanceImportResultDto {
  const counts = { new: 0, update: 0, fix: 0, skip: 0 };
  for (const r of rows) counts[r.outcome]++;
  return {
    dryRun,
    written,
    rows: rows.map((r) => ({
      row: r.row,
      outcome: r.outcome,
      reasons: r.reasons,
      ...(r.studentId && { studentId: r.studentId }),
      ...(r.accountId && { accountId: r.accountId }),
      ...(r.amount !== undefined && { amount: r.amount }),
      ...(r.previousAmount !== undefined && { previousAmount: r.previousAmount }),
    })),
    counts,
  };
}
