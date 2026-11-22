import { normalizeSearch } from '@app/common-utils';
import type { Student } from '../common/entities/student.entity';
import { buildFullName } from '../common/mappers';
import { phoneMatches } from './guardian-directory';
/**
 * Whether `student` matches an already-normalised search term.
 *
 * The term may be a full name ("abishek kumar", "abishek thakur"), so it is
 * compared with the joined name as well as each part. Stored names are
 * normalised the same way: imported rows carry padded parts, and a field typed
 * as required can still be absent at runtime — which must not fail the whole
 * school's search.
 */
export function studentMatchesSearch(
  student: Pick<Student, 'firstName' | 'middleName' | 'lastName' | 'studentNumber'>,
  term: string,
): boolean {
  return [
    student.firstName,
    student.lastName,
    student.studentNumber,
    buildFullName(student),
    `${student.firstName ?? ''} ${student.lastName ?? ''}`,
  ].some(candidate => normalizeSearch(candidate).includes(term));
}

/**
 * ACAD-5.B02 (#1257.3) — the roster search: the student as above, or a
 * guardian's given name, surname or full name. A guardian's phone matches
 * only when `phones` is set (callers who see guardian contacts), with the
 * typed and stored numbers reduced to digits alike.
 */
export function rosterMatchesSearch(
  student: Pick<Student, 'firstName' | 'middleName' | 'lastName' | 'studentNumber' | 'guardians'>,
  term: string,
  opts: { phones: boolean },
): boolean {
  if (studentMatchesSearch(student, term)) return true;
  return (student.guardians ?? []).some((g) =>
    [g.firstName, g.lastName, `${g.firstName ?? ''} ${g.lastName ?? ''}`].some((c) => normalizeSearch(c).includes(term))
    || (opts.phones && (phoneMatches(g.phone, term) || phoneMatches(g.alternatePhone, term))));
}
