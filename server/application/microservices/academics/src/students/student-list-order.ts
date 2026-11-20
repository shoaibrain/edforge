import { createHash } from 'crypto';
import { getGradeIndex, type StudentListSort } from '@aibrains/shared-types';
import { normalizeSearch } from '@app/common-utils';
import type { Student } from '../common/entities/student.entity';

type Sortable = Pick<Student, 'studentId' | 'firstName' | 'lastName' | 'currentGradeLevel' | 'enrollmentDate'>;

/** Surname, given name, then id, as the Students tab orders a group. */
function byName(a: Sortable, b: Sortable): number {
  return normalizeSearch(a.lastName).localeCompare(normalizeSearch(b.lastName))
    || normalizeSearch(a.firstName).localeCompare(normalizeSearch(b.firstName))
    || a.studentId.localeCompare(b.studentId);
}

/** Known grade codes in grade order, then any other code in numeric-aware text order. */
function byGrade(a: Sortable, b: Sortable): number {
  const ga = a.currentGradeLevel ?? '';
  const gb = b.currentGradeLevel ?? '';
  const ia = getGradeIndex(ga);
  const ib = getGradeIndex(gb);
  if (ia !== ib) {
    if (ia < 0) return 1;
    if (ib < 0) return -1;
    return ia - ib;
  }
  return ga.localeCompare(gb, undefined, { numeric: true });
}

function byEnrollmentDate(a: Sortable, b: Sortable): number {
  if (a.enrollmentDate === b.enrollmentDate) return 0;
  if (!a.enrollmentDate) return 1;
  if (!b.enrollmentDate) return -1;
  return a.enrollmentDate.localeCompare(b.enrollmentDate);
}

export function compareStudents(sort: StudentListSort): (a: Sortable, b: Sortable) => number {
  if (sort === 'grade') return (a, b) => byGrade(a, b) || byName(a, b);
  if (sort === 'enrollmentDate') return (a, b) => byEnrollmentDate(a, b) || byName(a, b);
  return byName;
}

/**
 * The query a sorted page belongs to. Its cursor carries this, so a cursor
 * cannot resume a different sort, filter, search or school.
 */
export function listFingerprint(schoolId: string, query: Record<string, string | undefined>): string {
  const canonical = JSON.stringify([schoolId, ...Object.keys(query).sort().map((k) => [k, query[k] ?? ''])]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
