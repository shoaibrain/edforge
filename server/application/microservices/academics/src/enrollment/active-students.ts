import type { Enrollment } from '../common/entities/enrollment.entity';

/**
 * #1958 / #1952 — the one definition of an active student, for the free-tier
 * cap and the invoice. See docs/architecture/signup-billing-storage.md.
 *
 * Student-centric: a student counts once per tenant, by the status of their
 * most recent enrollment row (latest entry date, then the active status wins a
 * tie). `enrolled`, `active` and `suspended` count (the seat is still held);
 * `pending` admissions, `provisional` next-year rows, `withdrawn`,
 * `transferred`, `graduated`, `expelled`, `completed` and test records do not.
 * A student readmitted after a withdrawal has a newer enrolled row and counts
 * once; a student promoted into next year keeps one count because the older
 * row is superseded, not added; a provisional row does not change the count
 * until the year flip makes it `enrolled`.
 */
export const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['enrolled', 'active', 'suspended']);

const entryOf = (e: Pick<Enrollment, 'entryDate' | 'enrollmentDate'>): string => e.entryDate ?? e.enrollmentDate ?? '';

export function activeStudentIds(
  enrollments: ReadonlyArray<Pick<Enrollment, 'studentId' | 'status' | 'entryDate' | 'enrollmentDate' | 'isTestRecord'>>,
  testStudentIds: ReadonlySet<string> = new Set(),
): Set<string> {
  const latest = new Map<string, (typeof enrollments)[number]>();
  for (const e of enrollments) {
    if (e.isTestRecord || testStudentIds.has(e.studentId)) continue;
    if (e.status === 'provisional') continue;
    const cur = latest.get(e.studentId);
    if (!cur) { latest.set(e.studentId, e); continue; }
    const a = entryOf(e);
    const b = entryOf(cur);
    if (a > b || (a === b && ACTIVE_STATUSES.has(e.status) && !ACTIVE_STATUSES.has(cur.status))) latest.set(e.studentId, e);
  }
  const out = new Set<string>();
  for (const [id, e] of latest) if (ACTIVE_STATUSES.has(e.status)) out.add(id);
  return out;
}

export const countActiveStudents = (
  enrollments: Parameters<typeof activeStudentIds>[0],
  testStudentIds?: ReadonlySet<string>,
): number => activeStudentIds(enrollments, testStudentIds).size;
