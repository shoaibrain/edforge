import type {
  FeeAssignmentMode, FeeFrequency, FeeStructureImportReasonCode, FeeStructureImportResultDto, FeeStructureImportRowDto, FeeType,
} from '@aibrains/shared-types';
import { importAmount, sameMoney } from '../student-accounts/opening-balance-import';
import { normalizeFeeName } from './fee-structure-identity';

type Reason = FeeStructureImportRowDto['reasons'][number];

/** A row as the check leaves it; only a `new` row carries the fee to create. */
export interface CheckedFeeRow extends FeeStructureImportRowDto {
  fee?: {
    name: string;
    description?: string;
    feeType: FeeType;
    amount: number;
    frequency: FeeFrequency;
    gradeLevels: string[];
    assignmentMode: FeeAssignmentMode;
  };
}

/** The year's active fees, as far as the check needs them. */
export interface ExistingFee {
  feeStructureId: string;
  name: string;
  feeType: string;
  amount: number;
  frequency: string;
  gradeLevels?: string[];
}

const text = (v: unknown) => String(v ?? '').trim();
const word = (v: unknown) => text(v).toLowerCase().replace(/[\s_-]+/g, ' ');

const FEE_TYPES: Record<string, FeeType> = {
  tuition: 'tuition', 'tuition fee': 'tuition', 'monthly fee': 'tuition',
  admission: 'admission', 'admission fee': 'admission',
  exam: 'exam', examination: 'exam', 'exam fee': 'exam', 'examination fee': 'exam',
  transport: 'transport', bus: 'transport', 'bus fee': 'transport', van: 'transport', 'transport fee': 'transport',
  library: 'library', 'library fee': 'library',
  lab: 'lab', laboratory: 'lab', 'lab fee': 'lab',
  hostel: 'hostel', boarding: 'hostel', 'hostel fee': 'hostel',
  uniform: 'uniform',
  miscellaneous: 'miscellaneous', misc: 'miscellaneous', other: 'miscellaneous',
  custom: 'custom',
};

const FREQUENCIES: Record<string, FeeFrequency> = {
  monthly: 'monthly', month: 'monthly', 'per month': 'monthly',
  quarterly: 'quarterly', quarter: 'quarterly', 'per quarter': 'quarterly',
  term: 'term', termly: 'term', 'per term': 'term', terminal: 'term', 'each term': 'term',
  annual: 'annual', annually: 'annual', yearly: 'annual', year: 'annual', 'per year': 'annual',
  'one time': 'one_time', once: 'one_time', 'one off': 'one_time',
};

export const importFeeType = (v: unknown): FeeType | undefined => FEE_TYPES[word(v)];
export const importFrequency = (v: unknown): FeeFrequency | undefined => FREQUENCIES[word(v)];

/** "yes" marks a fee billed only to the students given it (bus, hostel); blank or "no" bills the whole grade. */
export function importAssignmentMode(v: unknown): FeeAssignmentMode | undefined {
  const w = word(v);
  if (['', 'no', 'false', 'n'].includes(w)) return 'grade';
  if (['yes', 'true', 'y', 'optional', 'opt in'].includes(w)) return 'opt_in';
  return undefined;
}

/**
 * A grades cell ("1, 2, 3", "Class 5; Class 6", blank or "all") as the
 * school's own grade codes. Blank or "all" is every grade (an empty list).
 * With the school's codes known, each entry must be one of them, matched
 * without case and with a leading "Class" or "Grade" dropped.
 */
export function importGrades(v: unknown, schoolGrades: readonly string[] | null): { grades: string[] } | { unknown: string } {
  const cell = text(v);
  if (cell === '' || /^all( grades| classes)?$/i.test(cell)) return { grades: [] };
  const grades: string[] = [];
  for (const raw of cell.split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
    const bare = raw.replace(/^(class|grade)\s+/i, '');
    const code = schoolGrades
      ? schoolGrades.find((g) => g.toLowerCase() === raw.toLowerCase()) ?? schoolGrades.find((g) => g.toLowerCase() === bare.toLowerCase())
      : bare.length <= 10 ? bare : undefined;
    if (!code) return { unknown: raw };
    if (!grades.includes(code)) grades.push(code);
  }
  return { grades };
}

const sameGrades = (a: readonly string[] = [], b: readonly string[] = []) =>
  [...new Set(a)].sort().join(',') === [...new Set(b)].sort().join(',');

/**
 * Check each row: `skip` an empty row or a fee the year already has; `fix`
 * a row with a bad cell, a fee repeated from an earlier row, or a fee whose
 * type and name the year already uses with other terms (changing a live fee
 * is done on the fee itself, where its versions are kept); otherwise `new`.
 */
export function checkFeeRows(
  rows: Array<Record<string, unknown>>,
  schoolGrades: readonly string[] | null,
  existing: readonly ExistingFee[],
): CheckedFeeRow[] {
  const seen = new Map<string, number>();
  return rows.map((raw, i): CheckedFeeRow => {
    const row = i + 1;
    const fix = (code: FeeStructureImportReasonCode, field: string, message: string, extra: Partial<Reason> & { name?: string } = {}): CheckedFeeRow => {
      const { name, ...reason } = extra;
      return { row, outcome: 'fix', reasons: [{ code, field, message, ...reason }], ...(name && { name }) };
    };
    if (Object.values(raw).every((v) => text(v) === '')) return { row, outcome: 'skip', reasons: [{ code: 'empty_row', message: 'The row is empty' }] };
    const name = text(raw.name);
    if (name.length < 1 || name.length > 200) return fix('name_invalid', 'name', 'A fee name of 1 to 200 characters is required');
    const feeType = importFeeType(raw.feeType);
    if (!feeType) return fix('fee_type_invalid', 'feeType', `Fee type must be one of tuition, admission, exam, transport, library, lab, hostel, uniform, miscellaneous or custom; got "${text(raw.feeType)}"`, { name });
    const amount = importAmount(raw.amount);
    if (amount === undefined || amount <= 0) return fix('amount_invalid', 'amount', `Amount must be more than 0 and at most 10,000,000, with at most two decimals; got "${text(raw.amount)}"`, { name });
    const frequency = importFrequency(raw.frequency);
    if (!frequency) return fix('frequency_invalid', 'frequency', `Frequency must be monthly, quarterly, term, annual or one time; got "${text(raw.frequency)}"`, { name });
    const grades = importGrades(raw.grades, schoolGrades);
    if ('unknown' in grades) return fix('grade_unknown', 'grades', `"${grades.unknown}" is not one of this school's grades`, { name });
    const assignmentMode = importAssignmentMode(raw.optional);
    if (!assignmentMode) return fix('optional_invalid', 'optional', `Optional must be yes or no; got "${text(raw.optional)}"`, { name });
    const description = text(raw.description);
    if (description.length > 1000) return fix('description_too_long', 'description', 'The description must be at most 1,000 characters', { name });

    const key = `${feeType}|${normalizeFeeName(name)}`;
    const earlier = seen.get(key);
    if (earlier !== undefined) return fix('repeated_in_file', 'name', `The same fee type and name as row ${earlier}`, { name, otherRow: earlier });
    seen.set(key, row);

    const live = existing.find((f) => `${f.feeType}|${normalizeFeeName(f.name)}` === key);
    if (live) {
      if (sameMoney(live.amount, amount) && live.frequency === frequency && sameGrades(live.gradeLevels, grades.grades)) {
        return { row, outcome: 'skip', reasons: [{ code: 'already_exists', message: `The year already has "${live.name}"` }], name, feeStructureId: live.feeStructureId };
      }
      return {
        ...fix('name_taken', 'name', `The year already has "${live.name}" with another amount, frequency or grades; change that fee instead`, { name }),
        feeStructureId: live.feeStructureId,
      };
    }
    return {
      row, outcome: 'new', reasons: [], name,
      fee: { name, ...(description && { description }), feeType, amount, frequency, gradeLevels: grades.grades, assignmentMode },
    };
  });
}

export function feeStructureImportResult(rows: CheckedFeeRow[], academicYear: string, dryRun: boolean, written: number): FeeStructureImportResultDto {
  const counts = { new: 0, fix: 0, skip: 0 };
  for (const r of rows) counts[r.outcome]++;
  return {
    dryRun,
    academicYear,
    written,
    rows: rows.map((r) => ({
      row: r.row,
      outcome: r.outcome,
      reasons: r.reasons,
      ...(r.name && { name: r.name }),
      ...(r.feeStructureId && { feeStructureId: r.feeStructureId }),
    })),
    counts,
  };
}
