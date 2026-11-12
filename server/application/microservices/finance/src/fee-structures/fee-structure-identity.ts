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
  enrollmentTypes?: readonly string[];
  autoApplyOnEnrollment?: boolean;
  taxRate?: number;
  taxType?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
}

/** Lowercased, trimmed, whitespace-collapsed: "Annual  Tuition" and "annual tuition" are one name. */
export function normalizeFeeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

const sortedSet = (values: readonly string[] | undefined) => [...new Set(values ?? [])].sort().join(',');

/**
 * Same key when every field that changes who is billed, or how much, is the
 * same. Unset optional fields take the stored defaults, so a create DTO and
 * the row it would write produce one key.
 */
export function feeStructureIdentityKey(fee: FeeStructureIdentityFields): string {
  return [
    fee.schoolId,
    fee.academicYear,
    normalizeFeeName(fee.name),
    fee.feeType,
    String(fee.amount),
    fee.frequency,
    sortedSet(fee.gradeLevels),
    sortedSet(fee.enrollmentTypes),
    String(fee.autoApplyOnEnrollment ?? false),
    String(fee.taxRate ?? 0),
    fee.taxType || 'none',
    fee.effectiveFrom ?? '',
    fee.effectiveTo ?? '',
  ].join('|');
}
