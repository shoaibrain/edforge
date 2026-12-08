/**
 * ACAD-3.B09 (#1264, ADR-05) — a classroom's staff with Ed-Fi classroom
 * positions and its weekly timetable, with dated history. Pure functions:
 * the section service persists what they return.
 *
 * `primaryTeacherId` / `coTeacherIds` stay on the section and always match
 * `staff[]` (the teacher of record, then everyone else), because section
 * scope (`DataScopeService.resolveTeacherScope`, `checkSectionWrite`) reads
 * them.
 */
import type {
  SectionMeeting,
  SectionMeetingHistory,
  SectionRuleIssue,
  SectionStaff,
  SectionStaffAssignment,
  SectionStaffHistory,
} from '@aibrains/shared-types';
import type { CourseSection } from '../common/entities/course.entity';

type StaffFields = Pick<CourseSection, 'staff' | 'primaryTeacherId' | 'coTeacherIds'>;

export function currentStaff(section: StaffFields): SectionStaffAssignment[] {
  if (section.staff?.length) return section.staff;
  return [
    ...(section.primaryTeacherId ? [{ staffId: section.primaryTeacherId, classroomPosition: 'TeacherOfRecord' as const }] : []),
    ...(section.coTeacherIds ?? []).map((staffId) => ({ staffId, classroomPosition: 'AssistantTeacher' as const })),
  ];
}

/**
 * The staff on the classroom on `date` (ADR-05): current assignments that had
 * begun, plus ended ones whose last day is on or after it (a change dated in
 * the future moves people to history before their last day).
 */
export function staffOnDate(
  section: StaffFields & Pick<CourseSection, 'staffHistory'>,
  date: string,
): SectionStaffAssignment[] {
  const applies = (s: { beginDate?: string; endDate?: string }) =>
    (!s.beginDate || s.beginDate <= date) && (!s.endDate || s.endDate >= date);
  return [...currentStaff(section).filter(applies), ...(section.staffHistory ?? []).filter(applies)];
}

export type TeachingRole = 'primary' | 'co' | 'staff';

/**
 * #1628 R4B-1: the one "who teaches this classroom on a date" rule, shared by
 * section scope (`DataScopeService`), the section-staff write grant and the
 * "sections I teach" reads. The teacher of record is `primary`, an assistant
 * teacher `co`, any other classroom position `staff`.
 */
export function teachingRoleOnDate(
  section: StaffFields & Pick<CourseSection, 'staffHistory'>,
  staffId: string,
  date: string,
): TeachingRole | null {
  const positions = staffOnDate(section, date).filter((s) => s.staffId === staffId).map((s) => s.classroomPosition);
  if (positions.length === 0) return null;
  if (positions.includes('TeacherOfRecord')) return 'primary';
  if (positions.includes('AssistantTeacher')) return 'co';
  return 'staff';
}

export function teachesOnDate(
  section: StaffFields & Pick<CourseSection, 'staffHistory'>,
  staffId: string,
  date: string,
): boolean {
  return teachingRoleOnDate(section, staffId, date) !== null;
}

export function teacherIdsOf(staff: readonly SectionStaff[]): { primaryTeacherId?: string; coTeacherIds: string[] } {
  return {
    primaryTeacherId: staff.find((s) => s.classroomPosition === 'TeacherOfRecord')?.staffId,
    coTeacherIds: staff.filter((s) => s.classroomPosition !== 'TeacherOfRecord').map((s) => s.staffId),
  };
}

export interface ResolvedStaff {
  staff: SectionStaff[];
  /** Issues with a staff[] the caller sent: new input, always refused. */
  issues: SectionRuleIssue[];
  /** Duplicates built from primaryTeacherId / coTeacherIds, which today's saves accept. */
  legacyDuplicates: string[];
}

const duplicates = (ids: readonly string[]) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** The staff a write leaves on the classroom, from staff[] or from the teacher id fields. */
export function resolveStaff(
  input: { staff?: SectionStaff[]; primaryTeacherId?: string; coTeacherIds?: string[] },
  existing: readonly SectionStaff[] = [],
): ResolvedStaff {
  if (input.staff) {
    const issues: SectionRuleIssue[] = [];
    const ofRecord = input.staff.filter((s) => s.classroomPosition === 'TeacherOfRecord');
    if (ofRecord.length !== 1) {
      issues.push({
        code: 'SECTION_TEACHER_OF_RECORD_REQUIRED', severity: 'error', field: 'staff',
        message: 'A classroom has exactly one teacher of record.', meta: { count: ofRecord.length },
      });
    }
    const dupes = duplicates(input.staff.map((s) => s.staffId));
    if (dupes.length) {
      issues.push({
        code: 'SECTION_STAFF_DUPLICATE', severity: 'error', field: 'staff',
        message: 'A person is listed more than once on the classroom staff.', meta: { staffIds: dupes },
      });
    }
    const ids = teacherIdsOf(input.staff);
    const conflict: Array<'primaryTeacherId' | 'coTeacherIds'> = [];
    if (input.primaryTeacherId && ofRecord.length === 1 && input.primaryTeacherId !== ids.primaryTeacherId) conflict.push('primaryTeacherId');
    if (input.coTeacherIds && !sameSet(input.coTeacherIds, ids.coTeacherIds)) conflict.push('coTeacherIds');
    if (conflict.length) {
      issues.push({
        code: 'SECTION_STAFF_CONFLICT', severity: 'error', field: 'staff',
        message: 'The teacher fields name different people from the staff list.', meta: { fields: conflict },
      });
    }
    return { staff: input.staff, issues, legacyDuplicates: [] };
  }
  if (input.primaryTeacherId === undefined && input.coTeacherIds === undefined) {
    return { staff: [...existing], issues: [], legacyDuplicates: [] };
  }
  const current = teacherIdsOf(existing);
  const primary = input.primaryTeacherId ?? current.primaryTeacherId;
  const coIds = input.coTeacherIds ?? current.coTeacherIds;
  const positionOf = (id: string) =>
    existing.find((s) => s.staffId === id && s.classroomPosition !== 'TeacherOfRecord')?.classroomPosition ?? 'AssistantTeacher';
  const staff: SectionStaff[] = [
    ...(primary ? [{ staffId: primary, classroomPosition: 'TeacherOfRecord' as const }] : []),
    ...coIds.map((staffId) => ({ staffId, classroomPosition: positionOf(staffId) })),
  ];
  return { staff, issues: [], legacyDuplicates: duplicates(staff.map((s) => s.staffId)) };
}

export function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const staffKey = (s: SectionStaff) => `${s.staffId}|${s.classroomPosition}`;

/**
 * The staff from `effectiveDate`: assignments that stay keep their begin
 * date, ended ones move to history with the day before as their last day,
 * and an assignment that began on or after that date never applied, so it
 * leaves no history.
 */
export function applyStaffChange(
  current: readonly SectionStaffAssignment[],
  next: readonly SectionStaff[],
  history: readonly SectionStaffHistory[],
  effectiveDate: string,
): { staff: SectionStaffAssignment[]; staffHistory: SectionStaffHistory[]; changed: boolean } {
  const before = new Map(current.map((s) => [staffKey(s), s]));
  const after = new Set(next.map(staffKey));
  const changed = before.size !== after.size || [...after].some((k) => !before.has(k));
  if (!changed) return { staff: [...current], staffHistory: [...history], changed };
  const endDate = dayBefore(effectiveDate);
  const ended = current
    .filter((s) => !after.has(staffKey(s)) && !(s.beginDate && s.beginDate > endDate))
    .map((s) => ({ ...s, endDate }));
  const staff = next.map((s) => before.get(staffKey(s)) ?? { ...s, beginDate: effectiveDate });
  return { staff, staffHistory: [...history, ...ended], changed };
}

const meetingKey = (m: SectionMeeting) => `${m.dayOfWeek}|${m.classPeriodId}`;

export function sameMeetings(a: readonly SectionMeeting[], b: readonly SectionMeeting[]): boolean {
  return sameSet(a.map(meetingKey), b.map(meetingKey));
}

/** Issues with a meetings[] the caller sent: new input, always refused. */
export function meetingIssues(meetings: readonly SectionMeeting[], schoolDays: readonly number[]): SectionRuleIssue[] {
  const issues: SectionRuleIssue[] = [];
  const seen = new Set<string>();
  for (const m of meetings) {
    if (seen.has(meetingKey(m))) {
      issues.push({
        code: 'SECTION_MEETING_DUPLICATE', severity: 'error', field: 'meetings',
        message: 'The same day and period is listed twice.', meta: { dayOfWeek: m.dayOfWeek, classPeriodId: m.classPeriodId },
      });
    }
    seen.add(meetingKey(m));
    if (!schoolDays.includes(m.dayOfWeek)) {
      issues.push({
        code: 'SECTION_MEETING_NOT_SCHOOL_DAY', severity: 'error', field: 'meetings',
        message: 'A meeting falls on a day the school is closed.',
        meta: { dayOfWeek: m.dayOfWeek, classPeriodId: m.classPeriodId, schoolDays: [...schoolDays] },
      });
    }
  }
  return issues;
}

/**
 * The timetable from `effectiveDate`. A PATCH that sends only a different
 * classPeriodId replaces stored meetings: that is what today's form sends to
 * mean "this period every day".
 */
export function applyMeetingChange(
  existing: Pick<CourseSection, 'meetings' | 'classPeriodId' | 'meetingsBeginDate' | 'meetingHistory'>,
  dto: { meetings?: SectionMeeting[]; classPeriodId?: string },
  effectiveDate: string,
): Pick<CourseSection, 'meetings' | 'classPeriodId' | 'meetingsBeginDate' | 'meetingHistory'> & { changed: boolean } {
  const oldMeetings = existing.meetings ?? [];
  const classPeriodId = dto.classPeriodId ?? existing.classPeriodId;
  const meetings = dto.meetings
    ?? (dto.classPeriodId !== undefined && dto.classPeriodId !== existing.classPeriodId ? [] : oldMeetings);
  const changed = !sameMeetings(oldMeetings, meetings) || classPeriodId !== existing.classPeriodId;
  if (!changed) return { ...existing, changed };
  const endDate = dayBefore(effectiveDate);
  const hadTimetable = oldMeetings.length > 0 || !!existing.classPeriodId;
  const applied = !(existing.meetingsBeginDate && existing.meetingsBeginDate > endDate);
  const entry: SectionMeetingHistory = {
    meetings: oldMeetings,
    ...(existing.classPeriodId && { classPeriodId: existing.classPeriodId }),
    ...(existing.meetingsBeginDate && { beginDate: existing.meetingsBeginDate }),
    endDate,
  };
  return {
    meetings,
    classPeriodId,
    meetingsBeginDate: effectiveDate,
    meetingHistory: [...(existing.meetingHistory ?? []), ...(hadTimetable && applied ? [entry] : [])],
    changed,
  };
}
