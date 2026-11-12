/**
 * When two fee structures are the same fee.
 *
 * Smoke scripts re-created the same fees on every run, so a school's catalog
 * held "Annual Tuition Fee" five times and the invoice page listed each copy.
 * Create refuses a copy of an active fee (409 FEE_STRUCTURE_DUPLICATE), and
 * `scripts/dedupe-fee-structures.ts` deactivates the copies already stored;
 * both use this key so they agree on what a copy is.
 *
 * Dependency-free so the script can import it.
 */

export interface FeeStructureIdentityFields {
  schoolId: string;
  academicYear: string;
  name: string;
  feeType: string;
  amount: number;
  frequency: string;
  gradeLevels?: readonly string[];
}

/** Lowercased, trimmed, whitespace-collapsed: "Annual  Tuition" and "annual tuition" are one name. */
export function normalizeFeeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Same school, year, name, type, amount, frequency and grade set ⇒ same key. */
export function feeStructureIdentityKey(fee: FeeStructureIdentityFields): string {
  const grades = [...new Set(fee.gradeLevels ?? [])].sort().join(',');
  return [
    fee.schoolId,
    fee.academicYear,
    normalizeFeeName(fee.name),
    fee.feeType,
    String(fee.amount),
    fee.frequency,
    grades,
  ].join('|');
}
