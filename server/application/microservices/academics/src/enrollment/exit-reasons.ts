import { BadRequestException } from '@nestjs/common';
import { EXIT_WITHDRAW_TYPE_DESCRIPTOR_CATALOG, resolveDescriptorEntry, type EdFiDescriptorEntry } from '@aibrains/shared-types';
import { flaggedRefusal, academicFlag } from '@app/common-utils';

/** A catalog entry from its URI, its code or one of its aliases. */
export function exitTypeEntry(input: string | undefined): EdFiDescriptorEntry | null {
  const value = input?.trim();
  if (!value) return null;
  return EXIT_WITHDRAW_TYPE_DESCRIPTOR_CATALOG.entries.find((e) => e.uri === value) ?? resolveDescriptorEntry('ExitWithdrawTypeDescriptor', value);
}

/**
 * ACAD-5.B11 (#1262.1, ADR-11) — the exit type a withdraw, transfer or
 * no-show stores, checked against the ExitWithdrawTypeDescriptor catalog.
 * Staged behind `acadExitReasonCatalog`: off stores what was given (or the
 * route's default) as today; warn also counts `AcadExitReasonUnknown` for a
 * value outside the catalog; enforce refuses it with 400 EXIT_REASON_UNKNOWN
 * and stores the canonical URI. The value is a catalog code, never personal
 * data, so it may appear in the error.
 */
export async function checkedExitType(route: string, given: string | undefined, fallback: string, tenantId: string): Promise<string> {
  const mode = await academicFlag('acadExitReasonCatalog', tenantId);
  const value = given?.trim() || fallback;
  if (mode !== 'warn' && mode !== 'enforce') return value;
  const entry = exitTypeEntry(value);
  if (entry) return mode === 'enforce' ? entry.uri : value;
  if (!given) return value;
  if (flaggedRefusal(mode, 'AcadExitReasonUnknown', { service: 'academics', route })) {
    throw new BadRequestException({
      code: 'EXIT_REASON_UNKNOWN',
      message: 'exitWithdrawTypeDescriptor is not in the ExitWithdrawTypeDescriptor catalog',
      meta: { field: 'exitWithdrawTypeDescriptor', value, allowed: EXIT_WITHDRAW_TYPE_DESCRIPTOR_CATALOG.entries.map((e) => e.code) },
    });
  }
  return value;
}
