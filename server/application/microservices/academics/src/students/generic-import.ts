import { RE_ENROLLABLE_STUDENT_STATUSES, guardianRelationshipSchema, type CreateStudentDto, type GuardianRelationship, type GenericImportResultDto, type ImportRowResultDto, type ImportRowReasonCode } from '@aibrains/shared-types';
import { normalizeSearch } from '@app/common-utils';
import type { Student } from '../common/entities/student.entity';
import { normalizeGender } from '../common/utils/import-normalize';
import { byConfidence, matchStudent, type StudentMatch } from './student-matching';
import { normalisePhone } from './contacts/contact-match';
import { phoneMatches } from './guardian-directory';

type Reason = ImportRowResultDto['reasons'][number];

/** One generic import row as the classifier leaves it: its outcome, and the student to create for a `new` row. */
export interface ClassifiedRow extends ImportRowResultDto {
  dto?: CreateStudentDto;
  /** Records the row may be (ACAD-5.B05 rule), strongest first. */
  matches: Array<{ student: Student; match: StudentMatch }>;
  /** ACAD-6.B07 — for an `update` row: the grade the returning student re-enrolls into. */
  reEnrollGrade?: string;
  /** The open classrooms of the row's grade and section in the chosen year. */
  sectionIds?: string[];
}

/** An open classroom of the import's year, as section placement matches it. */
export interface ImportClassroom {
  sectionId: string;
  gradeLevel?: string;
  sectionName?: string;
  sectionNumber?: string;
}

/** Classrooms by `grade|section` (the name or the section number), both compared without case, accents or extra spaces. */
export function classroomIndex(classrooms: ImportClassroom[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const c of classrooms) {
    if (!c.gradeLevel) continue;
    // A classroom made in bulk has a section number (A, B) and no name; a sheet may write either.
    const keys = new Set([c.sectionName, c.sectionNumber].filter((v): v is string => !!v?.trim()).map((v) => placementKey(c.gradeLevel as string, v)));
    for (const key of keys) index.set(key, [...(index.get(key) ?? []), c.sectionId]);
  }
  return index;
}

const placementKey = (grade: string, section: string) => `${normalizeSearch(grade)}|${normalizeSearch(section)}`;

/** A relationship as a sheet writes it (`Father`, `Local guardian`), or undefined when it is none the school records. */
export function importRelationship(value: string): GuardianRelationship | undefined {
  const parsed = guardianRelationshipSchema.safeParse(value.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  return parsed.success ? parsed.data : undefined;
}

const LEFT = new Set<string>(RE_ENROLLABLE_STUDENT_STATUSES);

/** A shorter number is part of too many others to say two guardians share one. */
const MIN_PHONE_DIGITS = 7;

/** Every number on a guardian the school has marked contactRestricted. */
function restrictedPhones(roster: Student[]): string[] {
  return roster.flatMap((s) => (s.guardians ?? [])
    .filter((g) => g.contactRestricted)
    .flatMap((g) => [g.phone, g.alternatePhone])
    .filter((p): p is string => !!p && normalisePhone(p).length >= MIN_PHONE_DIGITS));
}

/**
 * ACAD-6.B07 (#1263.2, ADR-08) — the returning student a row's
 * high-confidence matches point to: exactly one match, and that student has
 * left. More than one match with a leaver among them is ambiguous and needs an
 * explicit choice; a match on a current student is not a return.
 */
export function returningMatch(high: Array<{ student: Pick<Student, 'studentId' | 'status'> }>): { studentId: string } | 'ambiguous' | undefined {
  const leavers = high.filter((m) => LEFT.has(m.student.status));
  if (!leavers.length) return undefined;
  return high.length === 1 ? { studentId: leavers[0].student.studentId } : 'ambiguous';
}

const text = (v: unknown) => String(v ?? '').trim();
const reason = (code: ImportRowReasonCode, message: string, extra: Partial<Reason> = {}): Reason => ({ code, message, ...extra });

/**
 * ACAD-6.B06 (#1263.1, ADR-08) — the one classification of generic import
 * rows, used by the dry run, the synchronous import and the background job:
 * `skip` an empty row; `fix` a row missing a name, a valid birth date, a
 * known gender or a grade; `skip`
 * a row the roster already holds (a high-confidence match by the ACAD-5.B05
 * rule, leavers included); otherwise `new`, with any medium-confidence match
 * kept as a `possible_duplicate` reason, as the import has always flagged and
 * still imported them. The same child as an earlier row of the file is a
 * `fix` with `holdRepeatedRows` (flag `acadImportRepeatedRows` enforce);
 * otherwise it is imported as before, with a `repeated_in_file` reason.
 * With `returning` (ACAD-6.B07, flag `acadImportReturningMatch`), a row that
 * is a student who left is `update` (re-enroll that record) when a year was
 * chosen, else a `fix` asking for one.
 */
export function classifyGenericRows(
  rows: Array<Record<string, unknown>>,
  schoolId: string,
  roster: Student[],
  options: { holdRepeatedRows?: boolean; returning?: { yearChosen: boolean }; classrooms?: Map<string, string[]> } = {},
): ClassifiedRow[] {
  const candidates = roster.filter((s) => !s.mergedIntoStudentId);
  const seen = new Map<string, number>();
  const restricted = restrictedPhones(roster);
  // A sheet has no column for the mark, so a guardian on a marked number keeps it on the new record.
  const marked = (phone: string) => !!phone && normalisePhone(phone).length >= MIN_PHONE_DIGITS && restricted.some((p) => phoneMatches(p, phone));
  return rows.map((raw, i): ClassifiedRow => {
    const row = i + 1;
    const fix = (code: ImportRowReasonCode, field: string, message: string): ClassifiedRow => ({ row, outcome: 'fix', reasons: [reason(code, message, { field })], matches: [] });
    const firstName = text(raw.firstName);
    const lastName = text(raw.lastName);
    const dateOfBirth = text(raw.birthDate || raw.dateOfBirth);
    const gradeLevel = text(raw.gradeLevel || raw.currentGradeLevel);
    if (Object.values(raw).every((v) => text(v) === '')) return { row, outcome: 'skip', reasons: [reason('empty_row', 'The row is empty')], matches: [] };
    if (!firstName) return fix('first_name_required', 'firstName', 'First name is required');
    if (!lastName) return fix('last_name_required', 'lastName', 'Last name is required');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return fix('birth_date_invalid', 'birthDate', 'Birth date is required (YYYY-MM-DD format)');
    // Accept M/F/Male/Female/... via the shared normalizer (P0.5).
    const gender = normalizeGender(raw.gender);
    if (!gender) {
      return fix('gender_unknown', 'gender', `Unknown gender value: "${text(raw.gender)}". Accepted: M, F, Male, Female, Other, or prefer_not_to_say (case-insensitive).`);
    }
    if (!gradeLevel) return fix('grade_required', 'gradeLevel', 'Grade level is required');

    const key = `${normalizeSearch(`${firstName} ${lastName}`)}|${dateOfBirth}`;
    const earlier = seen.get(key);
    const repeated = earlier !== undefined ? reason('repeated_in_file', `The same child as row ${earlier}`, { otherRow: earlier }) : undefined;
    if (repeated && options.holdRepeatedRows) return { row, outcome: 'fix', reasons: [repeated], matches: [] };
    if (earlier === undefined) seen.set(key, row);

    const guardianRows = [
      { name: text(raw.guardianName), phone: text(raw.guardianPhone), email: text(raw.guardianEmail), relationship: text(raw.guardianRelationship), field: 'guardianRelationship' },
      { name: text(raw.guardian2Name), phone: text(raw.guardian2Phone), email: text(raw.guardian2Email), relationship: text(raw.guardian2Relationship), field: 'guardian2Relationship' },
    ].filter((g) => g.name);
    const unknownRelationship = guardianRows.find((g) => g.relationship && !importRelationship(g.relationship));
    if (unknownRelationship) {
      return fix('relationship_unknown', unknownRelationship.field, `Unknown relationship: "${unknownRelationship.relationship}". Accepted: ${guardianRelationshipSchema.options.join(', ')}.`);
    }
    const section = text(raw.section || raw.sectionName);
    const sectionIds = section && options.classrooms ? options.classrooms.get(placementKey(gradeLevel, section)) : undefined;
    const sectionFix = !section ? undefined
      : !options.classrooms ? fix('section_needs_year', 'section', 'Choose the academic year to place students in their section')
        : !sectionIds?.length ? fix('section_not_found', 'section', `No open classroom of grade ${gradeLevel} is named section "${section}" in the chosen year`)
          : undefined;
    const guardianPhones = guardianRows.map((g) => g.phone).filter(Boolean);
    const matches = candidates
      .map((student) => ({ student, match: matchStudent({ firstName, lastName, dateOfBirth, guardianPhones: guardianPhones.length ? guardianPhones : undefined }, student) }))
      .filter((m): m is { student: Student; match: StudentMatch } => !!m.match && m.match.confidence !== 'low')
      .sort((a, b) => byConfidence(a.match, b.match));
    const high = matches.filter((m) => m.match.confidence === 'high');
    const back = options.returning && returningMatch(high);
    if (back === 'ambiguous') {
      return { row, outcome: 'fix', matches, reasons: [reason('ambiguous_match', 'The row matches more than one record, one of them a student who left; re-enroll or admit them one by one', { studentIds: high.map((m) => m.student.studentId) })] };
    }
    if (back) {
      if (sectionFix && options.returning!.yearChosen) return { ...sectionFix, matches, studentId: back.studentId };
      return options.returning!.yearChosen
        ? { row, outcome: 'update', matches, studentId: back.studentId, reEnrollGrade: gradeLevel, sectionIds, reasons: [reason('returning_student', 'A student who left; the existing record is re-enrolled', { studentIds: [back.studentId] })] }
        : { row, outcome: 'fix', matches, studentId: back.studentId, reasons: [reason('returning_needs_year', 'A student who left: choose the academic year to re-enroll them into', { studentIds: [back.studentId] })] };
    }
    if (high.length) {
      // Still placed in its section's classrooms, so a rerun after a timeout or a redelivery converges.
      return {
        row, outcome: 'skip', matches, studentId: high[0].student.studentId,
        ...(sectionIds?.length && !sectionFix && { sectionIds }),
        reasons: [reason('already_here', high[0].match.reason, { studentIds: high.map((m) => m.student.studentId) }), ...(sectionFix?.reasons ?? [])],
      };
    }
    if (sectionFix) return { ...sectionFix, matches };
    const primary = Math.max(0, guardianRows.findIndex((g) => !marked(g.phone)));
    const dto: CreateStudentDto = {
      firstName,
      lastName,
      dateOfBirth,
      gender: gender as CreateStudentDto['gender'],
      schoolId,
      currentGradeLevel: gradeLevel,
      guardians: guardianRows.length ? guardianRows.map((g, i) => ({
        firstName: g.name.split(' ')[0] || g.name,
        lastName: g.name.split(' ').slice(1).join(' ') || lastName,
        relationship: (g.relationship && importRelationship(g.relationship)) || 'guardian',
        phone: g.phone || undefined,
        email: g.email || undefined,
        isPrimary: i === primary,
        hasPortalAccess: false,
        canPickup: !marked(g.phone),
        ...(marked(g.phone) && { contactRestricted: true }),
      })) : undefined,
    } as CreateStudentDto;
    return {
      row, outcome: 'new', matches, dto, sectionIds,
      reasons: [
        ...(repeated ? [repeated] : []),
        ...(matches.length ? [reason('possible_duplicate', matches[0].match.reason, { studentIds: matches.map((m) => m.student.studentId) })] : []),
      ],
    };
  });
}

/** The row as a response carries it: no draft student, no matched records. */
export function rowResult(r: ClassifiedRow): ImportRowResultDto {
  return { row: r.row, outcome: r.outcome, reasons: r.reasons, ...(r.studentId && { studentId: r.studentId }) };
}

/** The import's response: today's counters and lists, plus every row's outcome and the counts by outcome. */
export function genericImportResult(rows: ClassifiedRow[], dryRun: boolean, enrolled: number, placed?: number): GenericImportResultDto {
  const counts = { new: 0, update: 0, fix: 0, skip: 0 };
  for (const r of rows) counts[r.outcome]++;
  return {
    dryRun,
    imported: dryRun ? 0 : rows.filter((r) => r.outcome === 'new' && r.studentId).length,
    enrolled,
    skipped: counts.skip,
    errors: rows.filter((r) => r.outcome === 'fix').map((r) => {
      const last = r.reasons[r.reasons.length - 1];
      return { row: r.row, field: last.field ?? 'general', message: last.message };
    }),
    duplicates: rows
      .map((r) => ({ r, ms: r.outcome === 'skip' ? r.matches.filter((m) => m.match.confidence === 'high') : r.outcome === 'new' ? r.matches : [] }))
      .filter(({ ms }) => ms.length)
      .map(({ r, ms }) => ({
        row: r.row,
        matches: ms.map((m) => ({ studentId: m.student.studentId, name: `${m.student.firstName} ${m.student.lastName}`.trim(), confidence: m.match.confidence })),
      })),
    rows: rows.map(rowResult),
    counts,
    ...(placed !== undefined && { placed }),
  };
}

const WARN_CODES = new Set<ImportRowReasonCode>(['possible_duplicate', 'enrollment_failed', 'repeated_in_file', 'section_enroll_failed']);

/** A finished generic import as the job row records it (the IEMIS job shape, plus every row's outcome). */
export function genericJobCounts(result: GenericImportResultDto) {
  return {
    studentsCreated: result.imported,
    studentsEnrolled: result.enrolled,
    failed: result.counts.fix,
    skipped: result.skipped,
    findings: result.rows.flatMap((r) => r.reasons
      .filter((x) => r.outcome === 'fix' || WARN_CODES.has(x.code))
      .map((x) => ({ row: r.row, field: x.field ?? x.code, level: (r.outcome === 'fix' ? 'error' : 'warn') as 'error' | 'warn', message: x.message }))),
    duplicates: [],
    rowOutcomes: result.rows,
  };
}
