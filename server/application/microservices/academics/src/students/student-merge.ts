import { normalizeSearch } from '@app/common-utils';
import type { Guardian } from '../common/entities/student.entity';
import { normalisePhone, normaliseEmail } from './contacts/contact-match';

/**
 * ACAD-5.B06 (#1258.4) — the pure parts of merging two student records.
 *
 * A student-owned row names the student by id in its key, its index keys and
 * its `studentId`. Ids are UUIDs, so replacing the duplicate's id with the
 * survivor's in every string attribute moves the row and nothing else.
 */
export function rewriteRow<T extends Record<string, unknown>>(row: T, fromId: string, toId: string, studentName?: string): T {
  const swap = (v: unknown): unknown => {
    if (typeof v === 'string') return v.split(fromId).join(toId);
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
    return v;
  };
  const out = swap(row) as T;
  if (studentName && 'studentName' in out) (out as Record<string, unknown>).studentName = studentName;
  return out;
}

/** As rewriteRow, but an uploaded file stays at the storage key it was uploaded to. */
export function rewriteForMerge<T extends Record<string, unknown>>(row: T, fromId: string, toId: string, studentName?: string): T {
  const out = rewriteRow(row, fromId, toId, studentName);
  if ('storageKey' in row) (out as Record<string, unknown>).storageKey = row.storageKey;
  return out;
}

export function mentions(row: unknown, id: string): boolean {
  return JSON.stringify(row).includes(id);
}

function sameGuardian(a: Guardian, b: Guardian): boolean {
  const ea = normaliseEmail(a.email);
  const pa = normalisePhone(a.phone);
  if (ea && ea === normaliseEmail(b.email)) return true;
  if (pa && pa === normalisePhone(b.phone)) return true;
  return normalizeSearch(`${a.firstName} ${a.lastName}`) === normalizeSearch(`${b.firstName} ${b.lastName}`)
    && a.relationship === b.relationship;
}

/**
 * The survivor's guardians plus the duplicate's that are not already there
 * (same email, phone, or name and relationship). A carried guardian is never
 * primary and carries no portal link: a link row names the duplicate, so
 * access is provisioned again from the survivor.
 */
export function mergeGuardians(survivor: Guardian[] = [], duplicate: Guardian[] = []): { guardians: Guardian[]; added: number } {
  const out = [...survivor];
  let added = 0;
  for (const g of duplicate) {
    if (out.some((s) => sameGuardian(s, g))) continue;
    const carried: Guardian = { ...g, isPrimary: false, hasPortalAccess: false };
    delete carried.userId;
    delete carried.linkStatus;
    delete carried.linkFailureCode;
    delete carried.portalIntent;
    out.push(carried);
    added++;
  }
  return { guardians: out, added };
}
