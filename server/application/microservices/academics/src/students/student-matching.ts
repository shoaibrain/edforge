import { normalizeSearch } from '@app/common-utils';
import type { Student } from '../common/entities/student.entity';
import { phoneMatches } from './guardian-directory';

/**
 * ACAD-5.B05 (ADR-08) — the one rule that says whether a student record may
 * be the same child as an incoming one (or another record). Every status is a
 * candidate, students who left included. Names are compared case-, space- and
 * diacritic-insensitively. A guardian phone only corroborates: it never makes
 * a match on its own, since siblings share one.
 */
export type MatchConfidence = 'high' | 'medium' | 'low';
export type MatchReasonCode = 'name_dob_exact' | 'name_dob_similar' | 'surname_dob' | 'name_phone' | 'guardian_phone';

export interface MatchInput {
  firstName: string;
  lastName: string;
  dateOfBirth?: string;
  /** Phones of the incoming child's guardians, in any format. */
  guardianPhones?: string[];
}

export interface StudentMatch {
  confidence: MatchConfidence;
  reasons: MatchReasonCode[];
  /** Human text for the strongest reason, as the check-duplicate response has always carried. */
  reason: string;
}

export const MATCH_REASON_TEXT: Record<MatchReasonCode, string> = {
  name_dob_exact: 'Exact match on name and date of birth',
  name_dob_similar: 'Similar name with the same date of birth',
  surname_dob: 'Same last name and date of birth',
  name_phone: 'Same name and guardian phone, different date of birth',
  guardian_phone: 'Guardian phone matches',
};

const CONFIDENCE_RANK: Record<MatchConfidence, number> = { high: 0, medium: 1, low: 2 };
export const byConfidence = (a: { confidence: MatchConfidence }, b: { confidence: MatchConfidence }) =>
  CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence];

export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: a.length + 1 }, (_, j) => j);
  for (let i = 1; i <= b.length; i++) {
    const row = [i];
    for (let j = 1; j <= a.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (b[i - 1] === a[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[a.length];
}

/** Every phone on the record's guardians. */
export function guardianPhonesOf(student: Pick<Student, 'guardians'>): string[] {
  return (student.guardians ?? []).flatMap((g) => [g.phone, g.alternatePhone]).filter((p): p is string => !!p);
}

function sharesPhone(a: string[] | undefined, b: string[]): boolean {
  return !!a?.length && a.some((p) => b.some((q) => phoneMatches(q, p)));
}

export function matchStudent(input: MatchInput, candidate: Pick<Student, 'firstName' | 'lastName' | 'dateOfBirth' | 'guardians'>): StudentMatch | undefined {
  const first = normalizeSearch(input.firstName);
  const last = normalizeSearch(input.lastName);
  const cFirst = normalizeSearch(candidate.firstName);
  const cLast = normalizeSearch(candidate.lastName);
  const sameDob = !!input.dateOfBirth && input.dateOfBirth === candidate.dateOfBirth;
  const phone = sharesPhone(input.guardianPhones, guardianPhonesOf(candidate));

  let confidence: MatchConfidence | undefined;
  let code: MatchReasonCode | undefined;
  if (sameDob && first === cFirst && last === cLast) {
    confidence = 'high';
    code = 'name_dob_exact';
  } else if (sameDob && last === cLast) {
    [confidence, code] = similarity(first, cFirst) >= 0.7 ? ['medium', 'name_dob_similar'] : ['low', 'surname_dob'];
  } else if (sameDob && similarity(first, cFirst) >= 0.8 && similarity(last, cLast) >= 0.8) {
    confidence = 'medium';
    code = 'name_dob_similar';
  } else if (!sameDob && phone && first === cFirst && last === cLast) {
    return { confidence: 'medium', reasons: ['name_phone'], reason: MATCH_REASON_TEXT.name_phone };
  }
  if (!confidence || !code) return undefined;
  return { confidence, reasons: phone ? [code, 'guardian_phone'] : [code], reason: MATCH_REASON_TEXT[code] };
}
