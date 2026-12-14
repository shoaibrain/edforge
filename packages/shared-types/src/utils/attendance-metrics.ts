/**
 * ATT-S2.07 / ATT-S3.02 (#1670, #1673) — the one attendance membership
 * resolver and metrics library. The contract, with hand-computed fixtures, is
 * docs/decisions/attendance-metric-contract.md (#1655).
 *
 * - expectedRate = attended weight ÷ expected school days (the headline rate)
 * - markedRate   = attended weight ÷ recorded school days
 * - coveragePct  = recorded school days ÷ expected school days
 *
 * Each is a percent to one decimal, and null when its denominator is zero:
 * null means "not computable", 0 means zero.
 */
import {
  attendanceRateWeight,
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  type AttendanceCountingPolicy,
} from '../schemas/common-policies';

export interface MembershipEnrollment {
  studentId: string;
  status?: string;
  isActive?: unknown;
  isTestRecord?: boolean;
  entryDate?: string;
  enrollmentDate?: string;
  startDate?: string;
  exitWithdrawDate?: string;
  withdrawalDate?: string;
  endDate?: string;
  gradeLevel?: string;
  studentName?: string;
}

/** Inclusive ISO dates. */
export interface MembershipSpan {
  from: string;
  to: string;
}

export interface AttendanceMember {
  studentId: string;
  spans: MembershipSpan[];
  gradeLevel?: string;
  studentName?: string;
}

export interface AttendanceMembership {
  /** Every student with at least one valid span in the year, test records excluded. */
  students: Map<string, AttendanceMember>;
  /** Students left out because the student or any of their associations is a test record. */
  testStudentIds: Set<string>;
  /** Students whose only associations are pending or provisional. */
  pendingStudentIds: Set<string>;
  /** Students whose only associations have ended without an exit date (cannot be placed in time). */
  undatedExitStudentIds: Set<string>;
}

const OPEN_STATUSES: ReadonlySet<string> = new Set(['enrolled', 'active', 'suspended']);
const NOT_YET_MEMBER: ReadonlySet<string> = new Set(['pending', 'provisional']);
const BEFORE_ALL = '0000-01-01';
const AFTER_ALL = '9999-12-31';

const day = (s?: string) => (s ? s.slice(0, 10) : undefined);

/**
 * Valid membership spans per student. An open association (enrolled, active,
 * suspended) runs from its entry date with no end; an ended one (withdrawn,
 * graduated, transferred, completed, expelled) runs to its exit date
 * inclusive. Pending, provisional and tombstoned associations never make a
 * member. A legacy association with no status runs to its exit date when it
 * has one. A test record on the student (canonical) or on any association
 * (denormalized) removes the student entirely. Reconciliation is by
 * studentId only; display names play no part.
 */
export function resolveAttendanceMembership(
  enrollments: ReadonlyArray<MembershipEnrollment>,
  opts: { testStudentIds?: Iterable<string> } = {},
): AttendanceMembership {
  const testStudentIds = new Set(opts.testStudentIds ?? []);
  for (const e of enrollments) if (e.isTestRecord) testStudentIds.add(e.studentId);
  const students = new Map<string, AttendanceMember>();
  const pending = new Set<string>();
  const undated = new Set<string>();
  for (const e of enrollments) {
    if (testStudentIds.has(e.studentId) || e.isActive === false || e.isActive === 'false') continue;
    const status = e.status ?? '';
    if (NOT_YET_MEMBER.has(status)) { pending.add(e.studentId); continue; }
    const from = day(e.entryDate ?? e.enrollmentDate ?? e.startDate) ?? BEFORE_ALL;
    const exit = day(e.exitWithdrawDate ?? e.withdrawalDate ?? e.endDate);
    const to = OPEN_STATUSES.has(status) ? AFTER_ALL : status === '' ? exit ?? AFTER_ALL : exit;
    if (!to) { undated.add(e.studentId); continue; }
    if (to < from) continue;
    const member = students.get(e.studentId) ?? { studentId: e.studentId, spans: [] };
    member.spans.push({ from, to });
    if (e.gradeLevel && !member.gradeLevel) member.gradeLevel = e.gradeLevel;
    if (e.studentName && !member.studentName) member.studentName = e.studentName;
    students.set(e.studentId, member);
  }
  for (const id of students.keys()) { pending.delete(id); undated.delete(id); }
  return { students, testStudentIds, pendingStudentIds: pending, undatedExitStudentIds: undated };
}

export function inSpans(spans: ReadonlyArray<MembershipSpan>, date: string): boolean {
  return spans.some((s) => s.from <= date && date <= s.to);
}

/** The window's members: students with a span overlapping [from, to]. */
export function membersInWindow(membership: AttendanceMembership, window: MembershipSpan): AttendanceMember[] {
  return [...membership.students.values()].filter((m) => m.spans.some((s) => s.from <= window.to && s.to >= window.from));
}

/** The instructional dates on which the member belonged to the school. */
export function expectedDatesFor(instructionalDates: ReadonlyArray<string>, spans: ReadonlyArray<MembershipSpan>): string[] {
  return instructionalDates.filter((d) => inSpans(spans, d));
}

export interface ClassifiedRecords<R> {
  /** Inside a valid membership span: the only records that count. */
  inSpan: R[];
  /** The student has no valid membership in the year. */
  orphan: R[];
  /** The student is a member, but not on that date (before entry or after exit). */
  outOfSpan: R[];
  /** Test-record students: dropped silently, counted only. */
  test: R[];
}

export function classifyAttendanceRecords<R extends { studentId: string; date: string }>(
  records: ReadonlyArray<R>,
  membership: AttendanceMembership,
): ClassifiedRecords<R> {
  const out: ClassifiedRecords<R> = { inSpan: [], orphan: [], outOfSpan: [], test: [] };
  for (const r of records) {
    if (membership.testStudentIds.has(r.studentId)) { out.test.push(r); continue; }
    const m = membership.students.get(r.studentId);
    if (!m) out.orphan.push(r);
    else if (inSpans(m.spans, r.date.slice(0, 10))) out.inSpan.push(r);
    else out.outOfSpan.push(r);
  }
  return out;
}

export interface AttendanceMetrics {
  /** Instructional days in the member's spans (`schoolDays` in the monthly report). */
  expectedDays: number;
  /** Expected days with a record (`totalSchoolDays`). */
  recordedDays: number;
  /** Policy-weighted attended days, one decimal (half day 0.5). */
  attendedDays: number;
  /** Recorded days with any attending weight (present, late, remote, half day, early departure). */
  presentDays: number;
  absentDays: number;
  excusedDays: number;
  halfDays: number;
  /** Records on dates that are not expected days (a no-school day, or outside the span). Not counted. */
  offCalendarRecords: number;
  expectedRate: number | null;
  markedRate: number | null;
  coveragePct: number | null;
}

export const round1 = (n: number): number => Math.round(n * 10) / 10;

export function percent(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Math.min(100, round1((numerator / denominator) * 100)) : null;
}

/**
 * One student's metrics over their expected dates. A date with several
 * records counts once, at its best weight.
 */
export function studentAttendanceMetrics(
  expectedDates: ReadonlyArray<string>,
  records: ReadonlyArray<{ date: string; status: string }>,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): AttendanceMetrics {
  const expected = new Set(expectedDates);
  const best = new Map<string, { weight: number; status: string }>();
  let offCalendarRecords = 0;
  for (const r of records) {
    const date = r.date.slice(0, 10);
    if (!expected.has(date)) { offCalendarRecords++; continue; }
    const weight = attendanceRateWeight(r.status === 'tardy' ? 'late' : r.status, policy);
    const prev = best.get(date);
    if (!prev || weight > prev.weight) best.set(date, { weight, status: r.status });
  }
  let attended = 0;
  let presentDays = 0;
  let absentDays = 0;
  let excusedDays = 0;
  let halfDays = 0;
  for (const { weight, status } of best.values()) {
    attended += weight;
    if (status === 'excused') excusedDays++;
    else if (weight > 0) presentDays++;
    else absentDays++;
    if (status === 'half_day') halfDays++;
  }
  return metricsFrom(expected.size, best.size, attended, { presentDays, absentDays, excusedDays, halfDays, offCalendarRecords });
}

/** Totals over students (or days): sums of the parts, rates from the sums, never a mean of rates. */
export function sumAttendanceMetrics(parts: ReadonlyArray<AttendanceMetrics>): AttendanceMetrics {
  const sum = (k: keyof AttendanceMetrics) => parts.reduce((s, p) => s + ((p[k] as number) ?? 0), 0);
  return metricsFrom(sum('expectedDays'), sum('recordedDays'), sum('attendedDays'), {
    presentDays: sum('presentDays'),
    absentDays: sum('absentDays'),
    excusedDays: sum('excusedDays'),
    halfDays: sum('halfDays'),
    offCalendarRecords: sum('offCalendarRecords'),
  });
}

function metricsFrom(
  expectedDays: number,
  recordedDays: number,
  attended: number,
  counts: Pick<AttendanceMetrics, 'presentDays' | 'absentDays' | 'excusedDays' | 'halfDays' | 'offCalendarRecords'>,
): AttendanceMetrics {
  return {
    expectedDays,
    recordedDays,
    attendedDays: round1(attended),
    ...counts,
    expectedRate: percent(attended, expectedDays),
    markedRate: percent(attended, recordedDays),
    coveragePct: percent(recordedDays, expectedDays),
  };
}

/** IEMIS takes whole days per student per month: half up (2.5 → 3). */
export function iemisWholeDays(days: number): number {
  return Math.floor(round1(days) + 0.5);
}
