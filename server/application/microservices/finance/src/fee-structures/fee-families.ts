/**
 * Which fee structure ids count as the same fee when deciding whether a fee
 * is already billed.
 *
 * An invoice line names the fee structure id it was billed from, but the
 * same fee can sit under several ids:
 *   - identical active copies (`feeStructureIdentityKey`), stored before
 *     create refused them;
 *   - copies retired by `scripts/dedupe-fee-structures.ts`, which point at
 *     the kept fee through `duplicateOfFeeStructureId`;
 *   - versions from a financial edit, which point at the chain root through
 *     `versionParentId`;
 *   - a retired or deleted fee and the one created to replace it (deletes are
 *     soft), even when the replacement corrected the amount, tax or dates.
 * Without this, a term billed under one copy or an earlier version was not
 * recognised when billed again under another.
 */

import { feeStructureIdentityKey, normalizeFeeName, type FeeStructureIdentityFields } from './fee-structure-identity';

export interface FeeFamilyRow extends FeeStructureIdentityFields {
  feeStructureId: string;
  isActive: boolean;
  deletedAt?: string;
  versionParentId?: string;
  duplicateOfFeeStructureId?: string;
  academicYearId?: string;
}

/** Requested fee structure id → every id that counts as the same fee, itself included. */
export type FeeFamilies = ReadonlyMap<string, ReadonlySet<string>>;

/** The ids that count as the same fee as `feeStructureId`. */
export function feeFamilyOf(feeStructureId: string, families?: FeeFamilies): ReadonlySet<string> {
  return families?.get(feeStructureId) ?? new Set([feeStructureId]);
}

/**
 * The family of each requested id, from every fee structure row in the
 * requested fees' academic years, active or not. Links are followed
 * transitively: a copy of a fee that was later edited is in the same family
 * as the edit.
 */
export function buildFeeFamilies(rows: readonly FeeFamilyRow[], requestedIds: readonly string[]): FeeFamilies {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    let node = id;
    while (node !== root) {
      const next = parent.get(node)!;
      parent.set(node, root);
      node = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  // Year identity is the id: a fee created after a year was renamed carries
  // the new label, the one it replaces the old. A row without an id takes the
  // id other rows with its label carry.
  const idOfLabel = new Map(rows.flatMap((r) => (r.academicYearId ? [[r.academicYear, r.academicYearId] as const] : [])));
  rows = rows.map((r) => ({ ...r, academicYear: r.academicYearId ?? idOfLabel.get(r.academicYear) ?? r.academicYear }));

  for (const id of requestedIds) if (!parent.has(id)) parent.set(id, id);
  const firstByKey = new Map<string, string>();
  for (const row of rows) {
    if (!parent.has(row.feeStructureId)) parent.set(row.feeStructureId, row.feeStructureId);
    if (row.versionParentId) union(row.feeStructureId, row.versionParentId);
    if (row.duplicateOfFeeStructureId) union(row.feeStructureId, row.duplicateOfFeeStructureId);
    // A retired or deleted fee is the same fee as an identical one (F-10.3).
    const key = feeStructureIdentityKey(row);
    const first = firstByKey.get(key);
    if (first) union(row.feeStructureId, first);
    else firstByKey.set(key, row.feeStructureId);
  }

  // A fee is usually retired (a billed fee cannot be deleted) and re-created
  // to correct its amount, tax or dates, so such a row also joins the one live
  // fee with its name, type, frequency, grades and enrollment types. Several
  // live candidates mean distinct fees, and the strict key above stays the
  // only link.
  const byReplacementKey = new Map<string, { gone: string[]; live: string[] }>();
  for (const row of rows) {
    const key = replacementKey(row);
    const group = byReplacementKey.get(key) ?? { gone: [], live: [] };
    (row.isActive && !row.deletedAt ? group.live : group.gone).push(row.feeStructureId);
    byReplacementKey.set(key, group);
  }
  for (const { gone, live } of byReplacementKey.values()) {
    if (live.length !== 1) continue;
    for (const id of gone) union(id, live[0]);
  }

  const members = new Map<string, Set<string>>();
  for (const id of parent.keys()) {
    const root = find(id);
    if (!members.has(root)) members.set(root, new Set());
    members.get(root)!.add(id);
  }
  return new Map(requestedIds.map(id => [id, members.get(find(id))!]));
}

const sortedSet = (values: readonly string[] | undefined) => [...new Set(values ?? [])].sort().join(',');

function replacementKey(fee: FeeFamilyRow): string {
  return [
    fee.schoolId,
    fee.academicYear,
    normalizeFeeName(fee.name),
    fee.feeType,
    fee.frequency,
    sortedSet(fee.gradeLevels),
    sortedSet(fee.enrollmentTypes),
  ].join('|');
}
