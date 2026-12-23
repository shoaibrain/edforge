import { expectedDatesFor, type MembershipSpan } from '@aibrains/shared-types';

export const FOLLOW_UP_ROLES: ReadonlySet<string> = new Set(['Counselor', 'Principal']);
export const FOLLOW_UP_DAYS_DEFAULT = 5;
export const FOLLOW_UP_DAYS_MAX = 10;

export interface FollowUpItem {
  studentId: string;
  studentName: string;
  gradeLevel?: string;
  reason: 'absent_no_note';
  absentDates: string[];
  since: string | null;
  absentToday: boolean;
}

export interface FollowUpsResponse {
  schoolId: string;
  date: string;
  schoolDays: string[];
  items: FollowUpItem[];
  total: number;
  hasMore: boolean;
  lastEvaluatedKey?: string;
  partial?: true;
  sources: { absences: 'available'; referrals: 'not_recorded'; selfRequests: 'not_recorded' };
}

export interface FollowUpDayRecord {
  studentId: string;
  date: string;
  status: string;
  reason?: string | null;
  note?: string | null;
}

type Member = { gradeLevel: string; spans: MembershipSpan[] };

const hasText = (v: string | null | undefined) => typeof v === 'string' && v.trim().length > 0;
export const dayKey = (studentId: string, date: string) => `${studentId}#${date}`;

/** School-day absences inside the student's membership that carry no reason or note on the school-day row. */
export function bareAbsences(
  schoolDays: ReadonlyArray<string>,
  members: ReadonlyMap<string, Member>,
  byStudent: ReadonlyMap<string, ReadonlyArray<FollowUpDayRecord>>,
): Array<{ studentId: string; date: string }> {
  const out: Array<{ studentId: string; date: string }> = [];
  for (const [studentId, member] of members) {
    const expected = new Set(expectedDatesFor(schoolDays, member.spans));
    for (const r of byStudent.get(studentId) ?? []) {
      if (expected.has(r.date) && r.status === 'absent' && !hasText(r.reason) && !hasText(r.note)) out.push({ studentId, date: r.date });
    }
  }
  return out;
}

/**
 * The follow-up list from the bare absences that nothing else explains (a
 * section mark's reason or note, or leave asked or approved). `since` is the
 * start of the run of unexplained absences that ends on the student's latest
 * marked school day; an unmarked school day ends the run.
 */
export function followUpItems(
  schoolDays: ReadonlyArray<string>,
  today: string,
  members: ReadonlyMap<string, Member>,
  byStudent: ReadonlyMap<string, ReadonlyArray<FollowUpDayRecord>>,
  unexplained: ReadonlySet<string>,
): Array<Omit<FollowUpItem, 'studentName'>> {
  const items: Array<Omit<FollowUpItem, 'studentName'>> = [];
  const ordered = [...schoolDays].sort();
  for (const [studentId, member] of members) {
    const absentDates = ordered.filter((d) => unexplained.has(dayKey(studentId, d)));
    if (absentDates.length === 0) continue;
    const marked = new Set((byStudent.get(studentId) ?? []).map((r) => r.date));
    const markedDays = ordered.filter((d) => marked.has(d));
    let since: string | null = null;
    for (let i = markedDays.length - 1; i >= 0; i--) {
      const d = markedDays[i];
      if (!unexplained.has(dayKey(studentId, d))) break;
      const prev = ordered.indexOf(d) - 1;
      since = d;
      if (prev >= 0 && !marked.has(ordered[prev])) break;
    }
    items.push({
      studentId,
      gradeLevel: member.gradeLevel,
      reason: 'absent_no_note',
      absentDates,
      since,
      absentToday: absentDates.includes(today),
    });
  }
  return items;
}

export function sortFollowUps(items: FollowUpItem[]): FollowUpItem[] {
  return items.sort((a, b) => Number(b.absentToday) - Number(a.absentToday)
    || b.absentDates.length - a.absentDates.length
    || (a.since ?? '9999').localeCompare(b.since ?? '9999')
    || a.studentName.localeCompare(b.studentName)
    || a.studentId.localeCompare(b.studentId));
}
