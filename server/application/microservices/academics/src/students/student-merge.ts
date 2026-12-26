import { normalizeSearch } from '@app/common-utils';
import type { Guardian, Student } from '../common/entities/student.entity';
import { normalisePhone, normaliseEmail } from './contacts/contact-match';
import { guardianRecordBlocked, recordAccessRef, type RecordAccessBlock } from '../common/record-access';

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

/**
 * The same person: one contact record, or a shared email or phone with the same
 * name or relationship (a family may share a phone), or name and relationship.
 */
export function sameGuardian(a: Guardian, b: Guardian): boolean {
  if (a.contactId && a.contactId === b.contactId) return true;
  const ea = normaliseEmail(a.email);
  const pa = normalisePhone(a.phone);
  const reachedAlike = (!!ea && ea === normaliseEmail(b.email)) || (!!pa && pa === normalisePhone(b.phone));
  const sameName = normalizeSearch(`${a.firstName} ${a.lastName}`) === normalizeSearch(`${b.firstName} ${b.lastName}`);
  const sameRelationship = a.relationship === b.relationship;
  return reachedAlike ? sameName || sameRelationship : sameName && sameRelationship;
}

/** One person on both records: the kept row also takes these fields from the other. */
function combineRows(kept: Guardian, other: Guardian): Guardian {
  const restricted = !!other.contactRestricted && !kept.contactRestricted;
  const noPickup = other.canPickup === false && kept.canPickup !== false;
  if (!restricted && !noPickup) return kept;
  return { ...kept, ...(restricted && { contactRestricted: true }), ...(noPickup && { canPickup: false }) };
}

/**
 * The survivor's guardians plus the duplicate's that are not already there. A
 * guardian on both keeps the survivor's row, combined with the other one;
 * `combined` lists the survivor rows that changed. A carried
 * guardian is never primary and carries no portal link: a link row names the
 * duplicate, so access is provisioned again from the survivor.
 */
export function mergeGuardians(survivor: Guardian[] = [], duplicate: Guardian[] = []): { guardians: Guardian[]; added: number; combined: Guardian[] } {
  const out = [...survivor];
  let added = 0;
  for (const g of duplicate) {
    let found = false;
    out.forEach((row, i) => {
      if (!sameGuardian(row, g)) return;
      found = true;
      out[i] = combineRows(row, g);
    });
    if (found) continue;
    const carried: Guardian = { ...g, isPrimary: false, hasPortalAccess: false };
    delete carried.userId;
    delete carried.linkStatus;
    delete carried.linkFailureCode;
    delete carried.portalIntent;
    out.push(carried);
    added++;
  }
  return { guardians: out, added, combined: out.slice(0, survivor.length).filter((row, i) => row !== survivor[i]) };
}

/**
 * The survivor's blocks plus the duplicate's. A blocked person who is combined
 * into a survivor row is also blocked under that row's ids.
 */
export function mergeRecordAccessBlocks(
  survivor: Pick<Student, 'recordAccessBlocks'>,
  duplicate: Pick<Student, 'recordAccessBlocks' | 'guardians'>,
  merged: Guardian[],
): RecordAccessBlock[] | undefined {
  if (!duplicate.recordAccessBlocks?.length) return undefined;
  const blocked = (duplicate.guardians ?? []).filter((g) => guardianRecordBlocked(duplicate, g));
  const carried = merged.filter((row) => blocked.some((g) => sameGuardian(row, g))).map(recordAccessRef);
  const out = new Map<string, RecordAccessBlock>();
  for (const b of [...(survivor.recordAccessBlocks ?? []), ...duplicate.recordAccessBlocks, ...carried]) out.set(JSON.stringify(b), b);
  return [...out.values()];
}

/** Free-text notes of both records, the survivor's first; undefined when nothing has to change. */
export function mergeNotes(survivor?: string, duplicate?: string): string | undefined {
  const extra = duplicate?.trim();
  if (!extra || survivor?.includes(extra)) return undefined;
  return survivor?.trim() ? `${survivor.trim()}\n${extra}` : extra;
}
