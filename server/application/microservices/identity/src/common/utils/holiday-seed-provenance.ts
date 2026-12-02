/**
 * Holiday-seed provenance validation & edit-detection helpers (SEED-01 / S2).
 *
 * Ensures clients cannot forge `seedId`, `version`, or stamp `status: 'confirmed'`
 * onto a provisional seed, and detects whether a previously seed-imported Holiday
 * row has been modified by an operator so re-imports never clobber school edits.
 */

import { createHash } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import {
  validateHolidaySeedProvenance,
  type HolidaySeedProvenance,
} from '@aibrains/shared-types';
import type { Holiday } from '../entities/academic-year.entity';

/**
 * Validate an optional client-supplied `HolidaySeedProvenance` tuple against
 * the server's canonical `HOLIDAY_SEEDS` registry. Returns a fresh canonical
 * copy when valid, `undefined` when omitted, or throws `400 BadRequestException`
 * with `errorCode: 'INVALID_HOLIDAY_SEED_PROVENANCE'`.
 */
export function assertValidHolidaySeedProvenance(
  source: HolidaySeedProvenance | undefined,
): HolidaySeedProvenance | undefined {
  if (!source) return undefined;

  const result = validateHolidaySeedProvenance(source);
  if (!result.valid || !result.canonical) {
    throw new BadRequestException({
      code: 'INVALID_HOLIDAY_SEED_PROVENANCE',
      errorCode: 'INVALID_HOLIDAY_SEED_PROVENANCE',
      message: result.message ?? `Invalid holiday seed provenance for "${source.seedId}".`,
      details: {
        reason: result.reason,
        provided: source,
        ...(result.canonical ? { canonical: result.canonical } : {}),
      },
    });
  }

  return { ...result.canonical };
}

/**
 * Compute a deterministic fingerprint over the operator-editable fields of a
 * Holiday row. Stored at seed-import / auto-reconcile time so subsequent
 * re-imports can distinguish pristine seed rows from operator-customized rows.
 */
export function computeHolidayFingerprint(fields: {
  name: string;
  date: string;
  endDate?: string;
  holidayType: string;
  affectsStudents: boolean;
  affectsStaff: boolean;
}): string {
  const payload = JSON.stringify({
    name: fields.name.trim(),
    date: fields.date,
    endDate: fields.endDate ?? null,
    holidayType: fields.holidayType,
    affectsStudents: fields.affectsStudents,
    affectsStaff: fields.affectsStaff,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Returns `true` when an existing seed-imported Holiday row appears to have
 * been modified by an operator since import/last auto-reconcile.
 *
 * Checks:
 *   1. If `importedFingerprint` is stored, compare it against the current
 *      field fingerprint (catches any field mutation regardless of version).
 *   2. Fallback for legacy rows written before `importedFingerprint` existed:
 *      `version > 1`, or `updatedBy !== createdBy`, or `updatedAt !== createdAt`.
 */
export function isHolidayOperatorEdited(existing: Holiday): boolean {
  if (existing.importedFingerprint) {
    const current = computeHolidayFingerprint({
      name: existing.name,
      date: existing.date,
      endDate: existing.endDate,
      holidayType: existing.holidayType,
      affectsStudents: existing.affectsStudents,
      affectsStaff: existing.affectsStaff,
    });
    return current !== existing.importedFingerprint;
  }

  if ((existing.version ?? 1) > 1) return true;
  if (existing.updatedBy && existing.createdBy && existing.updatedBy !== existing.createdBy) {
    return true;
  }
  if (existing.updatedAt && existing.createdAt && existing.updatedAt !== existing.createdAt) {
    return true;
  }
  return false;
}
