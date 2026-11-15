import { normalizeSearch } from '@app/common-utils';
import type { Student } from '../common/entities/student.entity';
import { buildFullName } from '../common/mappers';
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
