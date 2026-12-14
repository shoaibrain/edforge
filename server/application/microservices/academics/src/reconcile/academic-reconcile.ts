import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Course, CourseSection } from '../common/entities/course.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { Grade } from '../common/entities/grade.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { SectionAttendanceTaken } from '../common/entities/section-attendance-taken.entity';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { associationCoversDate } from '../sections/roster-as-of';
import { membersOutsideCourse } from '../sections/grade-mismatch';
import { staffOnDate } from '../sections/section-staff';
import { duplicateGroups } from '../students/duplicate-candidates';

/**
 * ACAD-10.B02 (#1267) — the nightly, read-only academic reconciliation of one
 * tenant. Each check reuses the rule the request path uses:
 *
 *   GRADE_NOT_IN_COURSE          (1) an active classroom member whose grade is
 *                                outside the course's grades (the ACAD-3.B08
 *                                report's rule, `membersOutsideCourse`)
 *   GRADE_SECTION_MISSING        (2) a grade naming a classroom that no longer
 *                                exists (no row, or soft-deleted)
 *   GRADE_STUDENT_NOT_ENROLLED   (2) a grade whose student has no
 *                                StudentSchoolAssociation at that school for
 *                                the grade's year (any status: a student who
 *                                left keeps their history)
 *   SECTION_NO_TEACHER_OF_RECORD (3) an open, active classroom with no
 *                                TeacherOfRecord on it today (ACAD-3.B09
 *                                dated staff, `staffOnDate`)
 *   DUPLICATE_CANDIDATE_GROUPS   (4) groups of the ACAD-5.B05 matching rule
 *                                (`duplicateGroups`) per school roster,
 *                                merged records left out
 *   TEST_RECORD_IN_REPORTING     (5) an association of a test student
 *                                (ACAD-5.B07, POL-A6 recommended default)
 *                                without the marker, so the enrolled counts
 *                                and the reporting snapshot still count it
 *   SECTION_COUNTER_DRIFT        (6) an active classroom whose
 *                                `currentEnrollment` differs from its active
 *                                StudentSectionAssociations
 *   ATTENDANCE_MARKER_DRIFT      (7) over the last ATTENDANCE_WINDOW_DAYS days,
 *                                a classroom-day whose taken marker
 *                                `studentsRecorded` differs from the marks
 *                                saved for it, or that has marks and no marker;
 *                                only marks of students on that day's roster
 *                                count, as the marker does
 *
 * Pure apart from `loadTenantRows`, which only queries. Counts carry no
 * identifier. Repairs are ACAD-10.B03, owner-approved.
 */
export const RECONCILE_CHECKS = [
  'GRADE_NOT_IN_COURSE',
  'GRADE_SECTION_MISSING',
  'GRADE_STUDENT_NOT_ENROLLED',
  'SECTION_NO_TEACHER_OF_RECORD',
  'DUPLICATE_CANDIDATE_GROUPS',
  'TEST_RECORD_IN_REPORTING',
  'SECTION_COUNTER_DRIFT',
  'ATTENDANCE_MARKER_DRIFT',
] as const;
export type ReconcileCheck = (typeof RECONCILE_CHECKS)[number];
export type ReconcileCounts = Record<ReconcileCheck, number>;

export interface TenantRows {
  sections: CourseSection[];
  courses: Course[];
  sectionEnrollments: SectionEnrollment[];
  students: Student[];
  grades: Grade[];
  enrollments: Enrollment[];
  attendanceMarkers?: SectionAttendanceTaken[];
  attendanceMarks?: Array<Pick<SectionAttendance, 'sectionId' | 'date' | 'studentId'>>;
}

/** Days back from today the attendance marker check reads. */
export const ATTENDANCE_WINDOW_DAYS = 14;

const PREFIXES: Record<Exclude<keyof TenantRows, 'attendanceMarkers' | 'attendanceMarks'>, { prefix: string; entityType: string }> = {
  sections: { prefix: 'SECTION#', entityType: 'SECTION' },
  courses: { prefix: 'COURSE#', entityType: 'COURSE' },
  sectionEnrollments: { prefix: 'SEC_ENROLL#', entityType: 'SEC_ENROLL' },
  students: { prefix: 'STUDENT#', entityType: 'STUDENT' },
  grades: { prefix: 'GRADE#', entityType: 'GRADE' },
  enrollments: { prefix: 'ENROLLMENT#', entityType: 'ENROLLMENT' },
};

/** The most rows one tenant may hold in memory across the checks' prefixes; a larger tenant fails alone. */
export const TENANT_ROW_CAP = 400_000;

export class TenantRowCapError extends Error {
  constructor(cap: number) {
    super(`tenant holds more than ${cap} reconcile rows`);
    this.name = 'TenantRowCapError';
  }
}

async function queryPrefix<T>(
  doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenantId: string, prefix: string, entityType: string, budget: { left: number; cap: number },
): Promise<T[]> {
  const out: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      FilterExpression: 'entityType = :type',
      ExpressionAttributeValues: { ':t': tenantId, ':p': prefix, ':type': entityType },
      ExclusiveStartKey: startKey,
    }));
    const items = (page.Items ?? []) as T[];
    budget.left -= items.length;
    if (budget.left < 0) throw new TenantRowCapError(budget.cap);
    out.push(...items);
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

/**
 * Every row the checks read, by key prefix and every page, one prefix at a
 * time and at most `cap` rows in all, so one large tenant cannot exhaust the
 * function's memory.
 */
export async function loadTenantRows(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenantId: string, cap = TENANT_ROW_CAP, today?: string): Promise<TenantRows> {
  const budget = { left: cap, cap };
  const rows: Partial<TenantRows> = {};
  for (const k of Object.keys(PREFIXES) as Array<Exclude<keyof TenantRows, 'attendanceMarkers' | 'attendanceMarks'>>) {
    rows[k] = await queryPrefix(doc, table, tenantId, PREFIXES[k].prefix, PREFIXES[k].entityType, budget) as never;
  }
  if (today) {
    rows.attendanceMarkers = [];
    rows.attendanceMarks = [];
    for (let i = 0; i < ATTENDANCE_WINDOW_DAYS; i++) {
      const date = new Date(Date.parse(`${today}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10);
      rows.attendanceMarkers.push(...await queryPrefix<SectionAttendanceTaken>(doc, table, tenantId, `SEC_ATTEND_TAKEN#${date}#`, 'SECTION_ATTENDANCE_TAKEN', budget));
      rows.attendanceMarks.push(...await queryPrefix<SectionAttendance>(doc, table, tenantId, `SEC_ATTEND#${date}#`, 'SECTION_ATTENDANCE', budget));
    }
  }
  return rows as TenantRows;
}

export function reconcileTenant(rows: TenantRows, today: string): ReconcileCounts {
  const counts = Object.fromEntries(RECONCILE_CHECKS.map((c) => [c, 0])) as ReconcileCounts;
  const sectionByKey = new Map(rows.sections.map((s) => [s.entityKey, s]));
  const courseByKey = new Map(rows.courses.map((c) => [c.entityKey, c]));
  const studentById = new Map(rows.students.map((s) => [s.studentId, s]));
  const enrollmentKeys = new Set(rows.enrollments.map((e) => e.entityKey));
  const members = new Map<string, SectionEnrollment[]>();
  for (const m of rows.sectionEnrollments) {
    if (!m.isActive) continue;
    const key = EntityKeyBuilder.section(m.schoolId, m.sectionId);
    members.set(key, [...(members.get(key) ?? []), m]);
  }

  for (const section of rows.sections) {
    if (!section.isActive) continue;
    const roster = members.get(section.entityKey) ?? [];
    if ((section.currentEnrollment ?? 0) !== roster.length) counts.SECTION_COUNTER_DRIFT++;
    const open = section.status !== 'closed' && (!section.endDate || section.endDate >= today);
    if (open && !staffOnDate(section, today).some((s) => s.classroomPosition === 'TeacherOfRecord')) counts.SECTION_NO_TEACHER_OF_RECORD++;
    const course = section.courseId ? courseByKey.get(EntityKeyBuilder.course(section.schoolId, section.courseId)) : undefined;
    const courseGrades = course?.gradeLevels ?? [];
    if (courseGrades.length) counts.GRADE_NOT_IN_COURSE += membersOutsideCourse(roster, (id) => studentById.get(id), courseGrades).length;
  }

  for (const grade of rows.grades) {
    if (grade.sectionId) {
      const section = sectionByKey.get(EntityKeyBuilder.section(grade.schoolId, grade.sectionId));
      if (!section || !section.isActive) counts.GRADE_SECTION_MISSING++;
    }
    if (!enrollmentKeys.has(EntityKeyBuilder.enrollment(grade.schoolId, grade.academicYearId, grade.studentId))) counts.GRADE_STUDENT_NOT_ENROLLED++;
  }

  for (const e of rows.enrollments) {
    if (studentById.get(e.studentId)?.isTestRecord && !e.isTestRecord) counts.TEST_RECORD_IN_REPORTING++;
  }

  if (rows.attendanceMarkers && rows.attendanceMarks) {
    // The marker counts only students on that day's roster (refreshAttendanceTaken), so the marks are judged the same way.
    const associations = new Map<string, SectionEnrollment[]>();
    for (const m of rows.sectionEnrollments) associations.set(`${m.sectionId}#${m.studentId}`, [...(associations.get(`${m.sectionId}#${m.studentId}`) ?? []), m]);
    const marked = new Map<string, Set<string>>();
    for (const m of rows.attendanceMarks) {
      if (!(associations.get(`${m.sectionId}#${m.studentId}`) ?? []).some((a) => associationCoversDate(a as never, m.date))) continue;
      const key = `${m.date}#${m.sectionId}`;
      marked.set(key, (marked.get(key) ?? new Set()).add(m.studentId));
    }
    const markers = new Set<string>();
    for (const t of rows.attendanceMarkers) {
      const key = `${t.date}#${t.sectionId}`;
      markers.add(key);
      if ((marked.get(key)?.size ?? 0) !== t.studentsRecorded) counts.ATTENDANCE_MARKER_DRIFT++;
    }
    for (const key of marked.keys()) if (!markers.has(key)) counts.ATTENDANCE_MARKER_DRIFT++;
  }

  const rosters = new Map<string, Student[]>();
  for (const s of rows.students) {
    if (s.mergedIntoStudentId) continue;
    rosters.set(s.gsi1pk, [...(rosters.get(s.gsi1pk) ?? []), s]);
  }
  for (const roster of rosters.values()) counts.DUPLICATE_CANDIDATE_GROUPS += duplicateGroups(roster).length;
  return counts;
}
