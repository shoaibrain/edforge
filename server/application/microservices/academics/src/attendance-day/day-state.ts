/**
 * ATT-S1.01 (#1657), design #1654, metrics #1655 — one versioned record per
 * student per school day that decides who owns the day.
 *
 * Under `daily_presence` the first section to mark the student attending owns
 * the day (earliest `attendingSince`, then `sectionId`). Another section may
 * then record only Late (or legacy tardy) or Excused; those never change the
 * owner's status, reason, environment or weight. When the owner clears or
 * stops attending, ownership moves to the next attending section by the same
 * rule. Under `per_section_granular` there is no owner: the day is present when
 * enough recorded sections were attended.
 *
 * Pure: the write path (#1658) reads this record strongly consistently, applies
 * a mutation here and writes it back conditioned on `version`. Nothing here
 * discovers candidates through an index.
 */
import {
  attendanceRateWeight,
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  type AttendanceCountingPolicy,
  type AttendancePolicy,
} from '@aibrains/shared-types';
import { isHalfDay } from '../attendance/counted-day';

export const ATTENDING_STATUSES: ReadonlySet<string> = new Set(['present', 'late', 'tardy', 'remote', 'half_day', 'early_departure']);
/** What a section that does not own the day may record once another section owns it. */

export const isAttending = (status: string): boolean => ATTENDING_STATUSES.has(status);

export interface DaySectionEntry {
  status: string;
  reason?: string;
  environment?: string;
  /** Set when the section first became attending; kept across attending-to-attending edits. */
  attendingSince?: string;
  /** The section row's own version after this mutation. */
  version: number;
}

export interface SchoolDayProjection {
  status: 'present' | 'excused' | 'absent';
  /** Counting weight for the expected-day rate (#1655). */
  weight: number;
  halfDay?: boolean;
  ownerStatus?: string;
  reason?: string;
  environment?: string;
}

export interface DayState {
  schoolId: string;
  studentId: string;
  date: string;
  academicYearId?: string;
  policy: AttendancePolicy;
  sections: Record<string, DaySectionEntry>;
  ownerSectionId?: string;
  schoolDay?: SchoolDayProjection;
  version: number;
}

export type SectionMutation =
  | { kind: 'set'; sectionId: string; status: string; reason?: string; environment?: string; at: string }
  | { kind: 'clear'; sectionId: string };

export type ApplyOutcome = { ok: true; state: DayState; changed: boolean };

export class AttendancePolicyUnavailableError extends Error {
  readonly code = 'ATTENDANCE_POLICY_UNAVAILABLE';
  constructor() {
    super('The school attendance policy could not be read; the write is refused rather than counted under another policy.');
  }
}

/** A policy the write may use: an unresolved policy refuses, never falls back to granular (#1654). */
export function requirePolicy(policy: AttendancePolicy | undefined | null): AttendancePolicy {
  if (policy !== 'daily_presence' && policy !== 'per_section_granular') throw new AttendancePolicyUnavailableError();
  return policy;
}

export function emptyDayState(key: Pick<DayState, 'schoolId' | 'studentId' | 'date' | 'academicYearId'>, policy: AttendancePolicy): DayState {
  return { ...key, policy: requirePolicy(policy), sections: {}, version: 0 };
}

/** The owner chosen when the day has none (first write, transfer, backfill): earliest `attendingSince`, then `sectionId`. */
export function ownerOf(sections: Record<string, DaySectionEntry>): string | undefined {
  return Object.entries(sections)
    .filter(([, e]) => isAttending(e.status))
    .sort(([a, x], [b, y]) => (x.attendingSince ?? '').localeCompare(y.attendingSince ?? '') || a.localeCompare(b))[0]?.[0];
}

/** #1655: early departure counts a full day, half day 0.5, late 1; an absence with a reason still counts absent. */
export function dayWeight(status: string, counting: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY): number {
  if (status === 'early_departure') return 1;
  return attendanceRateWeight(status === 'tardy' ? 'late' : status, counting);
}

export function projectSchoolDay(
  state: Pick<DayState, 'policy' | 'sections' | 'ownerSectionId'>,
  counting: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): { ownerSectionId?: string; schoolDay?: SchoolDayProjection } {
  const entries = Object.values(state.sections);
  if (entries.length === 0) return {};
  const notPresent = (): SchoolDayProjection => {
    const excused = entries.some((e) => e.status === 'excused');
    const absent = entries.some((e) => e.status === 'absent');
    return excused && !absent ? { status: 'excused', weight: dayWeight('excused', counting) } : { status: 'absent', weight: 0 };
  };
  if (state.policy === 'daily_presence') {
    // The owner keeps the day while it still attends; a later Late can never take it over.
    const kept = state.ownerSectionId && isAttending(state.sections[state.ownerSectionId]?.status ?? '') ? state.ownerSectionId : undefined;
    const owner = kept ?? ownerOf(state.sections);
    if (!owner) return { schoolDay: notPresent() };
    const e = state.sections[owner];
    return {
      ownerSectionId: owner,
      schoolDay: { status: 'present', weight: dayWeight(e.status, counting), ...(e.status === 'half_day' && { halfDay: true }), ownerStatus: e.status, reason: e.reason, environment: e.environment },
    };
  }
  const attended = entries.filter((e) => isAttending(e.status)).length;
  const present = (attended / entries.length) * 100 >= counting.granularPresenceThresholdPct;
  if (!present) return { schoolDay: notPresent() };
  return isHalfDay(entries.map((e) => e.status))
    ? { schoolDay: { status: 'present', weight: dayWeight('half_day', counting), halfDay: true } }
    : { schoolDay: { status: 'present', weight: 1 } };
}

/**
 * Applies one section's create, update or clear. Every section's own mark is
 * recorded as given (a later class may mark the student absent: that is its
 * event); under daily_presence the day stays with its first attending owner
 * while that section still attends (#1659 decision, superseding the #1654
 * refusal). A no-op leaves the version alone; a real change
 * advances the day version once and the section's own version once.
 */
export function applySectionMutation(
  state: DayState,
  m: SectionMutation,
  counting: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): ApplyOutcome {
  requirePolicy(state.policy);
  const prev = state.sections[m.sectionId];
  const sections = { ...state.sections };
  if (m.kind === 'clear') {
    if (!prev) return { ok: true, state, changed: false };
    delete sections[m.sectionId];
  } else {
    if (prev && prev.status === m.status && prev.reason === m.reason && prev.environment === m.environment) {
      return { ok: true, state, changed: false };
    }
    const attendingSince = isAttending(m.status) ? (prev && isAttending(prev.status) ? prev.attendingSince : m.at) : undefined;
    sections[m.sectionId] = {
      status: m.status,
      ...(m.reason !== undefined && { reason: m.reason }),
      ...(m.environment !== undefined && { environment: m.environment }),
      ...(attendingSince && { attendingSince }),
      version: (prev?.version ?? 0) + 1,
    };
  }
  const projection = projectSchoolDay({ policy: state.policy, sections, ownerSectionId: state.ownerSectionId }, counting);
  return {
    ok: true,
    changed: true,
    state: { ...state, sections, ownerSectionId: projection.ownerSectionId, schoolDay: projection.schoolDay, version: state.version + 1 },
  };
}

/**
 * The day-state of a student-day that has section marks but no day-state yet
 * (saved before the cutover, or on a correction to an earlier date). Every
 * mark is kept as it is, even several attending ones; the owner is the
 * earliest attending mark, as if each had been saved through the protocol.
 */
export function seedDayState(
  key: Pick<DayState, 'schoolId' | 'studentId' | 'date' | 'academicYearId'>,
  policy: AttendancePolicy,
  marks: Array<{ sectionId: string; status: string; reason?: string; environment?: string; createdAt?: string; version?: number }>,
  counting: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): DayState {
  const state = emptyDayState(key, policy);
  if (marks.length === 0) return state;
  const sections: Record<string, DaySectionEntry> = {};
  for (const m of marks) {
    sections[m.sectionId] = {
      status: m.status,
      ...(m.reason && { reason: m.reason }),
      ...(m.environment && { environment: m.environment }),
      ...(isAttending(m.status) && { attendingSince: m.createdAt ?? '' }),
      version: m.version ?? 0,
    };
  }
  const projection = projectSchoolDay({ policy, sections }, counting);
  return { ...state, sections, ownerSectionId: projection.ownerSectionId, schoolDay: projection.schoolDay };
}

/**
 * #1661: whether a stored day-state still describes the student-day's marks.
 * A day-state goes stale when marks change on the legacy path (the flag was
 * switched off after day-states were written); a stale one is dropped and
 * re-seeded from the marks on the next save, never trusted.
 */
export function dayStateMatchesMarks(
  state: Pick<DayState, 'sections'>,
  marks: Array<{ sectionId: string; status: string; reason?: string }>,
): boolean {
  const ids = Object.keys(state.sections);
  if (ids.length !== marks.length) return false;
  return marks.every((m) => {
    const e = state.sections[m.sectionId];
    return !!e && e.status === m.status && (e.reason?.trim() || undefined) === (m.reason?.trim() || undefined);
  });
}

export type LegacyBucket = 'direct_only' | 'multi_attending' | 'inconsistent_derived';

/**
 * How a day recorded before cutover is classified (#1654). History is kept as
 * it is; no section owner is invented for a direct-only school-day row.
 */
export function legacyBucket(input: {
  sectionStatuses: Array<{ sectionId: string; status: string }>;
  schoolDay?: { status: string; derivedFrom?: string };
}): LegacyBucket | undefined {
  const attending = input.sectionStatuses.filter((s) => isAttending(s.status));
  if (input.sectionStatuses.length === 0) return input.schoolDay ? 'direct_only' : undefined;
  if (attending.length > 1) return 'multi_attending';
  if (input.schoolDay?.derivedFrom === 'section_attendance') {
    const expected = attending.length > 0 ? 'present' : undefined;
    if (expected && input.schoolDay.status !== expected) return 'inconsistent_derived';
  }
  return undefined;
}

/** Storage keys: one item per student per day; listed by date on the existing GSI3 date partition. */
export const DayStateKeys = {
  entityKey: (date: string, studentId: string) => `ATTEND_DAY#${date}#${studentId}`,
  gsi3sk: (studentId: string) => `ATTEND_DAY#${studentId}`,
};
