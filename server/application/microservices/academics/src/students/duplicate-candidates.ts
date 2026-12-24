import type { DuplicateCandidateGroupDto } from '@aibrains/shared-types';
import { normalizeSearch } from '@app/common-utils';
import type { Student } from '../common/entities/student.entity';
import { byConfidence, guardianPhonesOf, matchStudent } from './student-matching';

type Pair = DuplicateCandidateGroupDto['pairs'][number];

export const duplicateDismissalPrefix = (schoolId: string) => `STUDENT_DUPLICATE_DISMISSAL#${schoolId}#`;

/** The pair as `duplicateGroups` keys it, whatever order it was named in. */
export const duplicatePairKey = (a: string, b: string) => [a, b].sort((x, y) => x.localeCompare(y)).join('|');

/**
 * ACAD-5.B05 (#1258.3) — the roster's duplicate candidates. Pairs are only
 * compared where the matching rule could match: the same date of birth, or
 * the same normalised name (the name-and-phone rule). Records linked by a
 * high or medium pair form one group; a low match (surname and date of birth
 * only, as with twins) links nothing. A dismissed pair links nothing either,
 * though its two records may still share a group through a third.
 */
export function duplicateGroups(roster: Student[], dismissed: ReadonlySet<string> = new Set()): DuplicateCandidateGroupDto[] {
  const buckets = new Map<string, Student[]>();
  const add = (key: string, s: Student) => buckets.set(key, [...(buckets.get(key) ?? []), s]);
  for (const s of roster) {
    if (s.dateOfBirth) add(`d:${s.dateOfBirth}`, s);
    add(`n:${normalizeSearch(s.firstName)}|${normalizeSearch(s.lastName)}`, s);
  }

  const pairs = new Map<string, Pair>();
  for (const members of buckets.values()) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const [a, b] = [members[i], members[j]].sort((x, y) => x.studentId.localeCompare(y.studentId));
        const key = `${a.studentId}|${b.studentId}`;
        if (pairs.has(key) || dismissed.has(key)) continue;
        const m = matchStudent({ firstName: a.firstName, lastName: a.lastName, dateOfBirth: a.dateOfBirth, guardianPhones: guardianPhonesOf(a) }, b);
        if (m && m.confidence !== 'low') {
          pairs.set(key, { studentIds: [a.studentId, b.studentId], confidence: m.confidence, reasonCodes: m.reasons });
        }
      }
    }
  }

  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const p = parent.get(id) ?? id;
    if (p === id) return id;
    const root = find(p);
    parent.set(id, root);
    return root;
  };
  for (const { studentIds: [a, b] } of pairs.values()) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }

  const byId = new Map(roster.map((s) => [s.studentId, s]));
  const groups = new Map<string, { ids: Set<string>; pairs: Pair[] }>();
  for (const pair of pairs.values()) {
    const root = find(pair.studentIds[0]);
    const g = groups.get(root) ?? { ids: new Set<string>(), pairs: [] };
    pair.studentIds.forEach((id) => g.ids.add(id));
    g.pairs.push(pair);
    groups.set(root, g);
  }

  return [...groups.values()]
    .map(({ ids, pairs: groupPairs }) => {
      const students = [...ids].map((id) => byId.get(id)!).sort((a, b) => a.studentId.localeCompare(b.studentId));
      groupPairs.sort((a, b) => byConfidence(a, b) || a.studentIds.join().localeCompare(b.studentIds.join()));
      return {
        confidence: groupPairs.some((p) => p.confidence === 'high') ? 'high' as const : 'medium' as const,
        students: students.map((s) => ({
          studentId: s.studentId,
          firstName: s.firstName,
          lastName: s.lastName,
          ...(s.studentNumber && { studentNumber: s.studentNumber }),
          dateOfBirth: s.dateOfBirth,
          currentGradeLevel: s.currentGradeLevel,
          status: s.status,
        })),
        pairs: groupPairs,
      };
    })
    .sort((a, b) => byConfidence(a, b) || a.students[0].studentId.localeCompare(b.students[0].studentId));
}
