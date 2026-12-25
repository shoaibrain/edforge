/**
 * School Attendance Entity (Ed-Fi: StudentSchoolAttendanceEvent)
 *
 * Records whether a student attended school on a given date.
 * One record per student per date. Typically derived from section attendance.
 *
 * Key Structure:
 * - PK: TENANT#{tenantId}
 * - SK: SCH_ATTEND#{date}#{studentId}
 *
 * GSI3 (Date-based, school-scoped):
 * - GSI3PK: TENANT#{tid}#SCHOOL#{sid}#DATE#{date}
 * - GSI3SK: SCH_ATTEND#{studentId}
 *
 * GSI2 (Student-centric):
 * - GSI2PK: TENANT#{tid}#STUDENT#{studentId}
 * - GSI2SK: SCH_ATTEND#{date}
 */

import {
  BaseEntity,
  EntityKeyBuilder,
  GSIKeyBuilder,
  AttendanceStatus,
} from './base.entity';

export interface SchoolAttendance extends BaseEntity {
  entityType: 'SCHOOL_ATTENDANCE';

  // Identity
  schoolAttendanceId: string;

  // References
  studentId: string;
  studentName?: string;
  schoolId: string;
  academicYearId: string;

  // Date
  date: string;  // ISO date (YYYY-MM-DD)
  dayOfWeek: number;  // 0-6 (Sunday-Saturday)

  // Status
  status: AttendanceStatus;

  // Ed-Fi descriptors + event duration (Sprint 4 daily roll-call)
  attendanceEventCategory?: string;
  attendanceEventReason?: string;
  eventDuration?: number;  // Ed-Fi: fraction of the instructional day present (0..1)

  // Derivation metadata
  derivedFrom?: 'section_attendance' | 'direct';
  derivedAt?: string;  // ISO timestamp
  /** #1657: the section that owns the day under daily_presence, and the day's counting weight (#1655). */
  ownerSectionId?: string;
  dayWeight?: number;
  /** Present, and no class saw the student for a whole day; see attendance/counted-day.ts. */
  halfDay?: boolean;
  /**
   * #1660: a direct row kept while section roll call says otherwise. Set by the
   * day-state projection, cleared by the school-level resolution.
   */
  legacyConflict?: 'DIRECT_WITH_SECTIONS';
  sectionDayStatus?: string;
  resolution?: SchoolDayResolution;

  // Times
  checkInTime?: string;
  checkOutTime?: string;

  // Notes
  note?: string;
  reason?: string;

  // Verification
  recordedBy: string;
  verifiedBy?: string;
  verifiedAt?: string;

  // Parent notification
  parentNotified?: boolean;
  parentNotifiedAt?: string;

  // GSI Keys
  gsi3pk: string;
  gsi3sk: string;
  gsi2pk: string;
  gsi2sk: string;
}

export interface SchoolDayResolution {
  decision: 'keep_direct' | 'use_sections';
  reason?: string;
  resolvedBy: string;
  resolvedAt: string;
  /** The direct row as it was, when `use_sections` replaced it. */
  replaced?: { status: string; recordedBy?: string; updatedAt?: string; reason?: string; note?: string };
}

/**
 * Attendance summary for reporting (shared between school/section contexts)
 */
export interface AttendanceSummary {
  studentId: string;
  schoolId: string;
  academicYearId: string;
  termId?: string;
  dateRange: {
    start: string;
    end: string;
  };
  totalDays: number;
  present: number;
  absent: number;
  late: number;
  excused: number;
  halfDay: number;
  attendanceRate: number;
}

/**
 * What the reads that walk a school's days load from each row. A year at 2,000
 * students is 440,000 rows, and unmarshalling the whole row took most of the
 * request. A field one of those reads starts to use has to be listed here.
 */
export const SCHOOL_DAY_FIELDS = [
  'entityType', 'schoolId', 'studentId', 'studentName', 'academicYearId', 'date',
  'status', 'halfDay', 'dayWeight', 'derivedFrom', 'isActive', 'isTestRecord',
] as const;

/**
 * Create a new SchoolAttendance entity with proper keys
 */
export function createSchoolAttendanceEntity(
  tenantId: string,
  schoolAttendanceId: string,
  studentId: string,
  schoolId: string,
  date: string,
  data: Omit<SchoolAttendance,
    | 'tenantId' | 'entityKey' | 'entityType'
    | 'schoolAttendanceId' | 'studentId' | 'schoolId'
    | 'date' | 'dayOfWeek'
    | 'gsi3pk' | 'gsi3sk' | 'gsi2pk' | 'gsi2sk'
  >,
): SchoolAttendance {
  const d = new Date(date);

  return {
    tenantId,
    entityKey: EntityKeyBuilder.schoolAttendance(date, studentId),
    entityType: 'SCHOOL_ATTENDANCE',
    schoolAttendanceId,
    studentId,
    schoolId,
    date,
    dayOfWeek: d.getDay(),
    // Provenance defaults to 'direct'. Only the derivation service creates
    // 'section_attendance' records, and it sets derivedFrom explicitly (via
    // `data`, which is spread last and wins). So any record built without an
    // explicit provenance is a directly-recorded, authoritative school-day
    // event — the precedence rule in school-attendance-derivation.service
    // relies on this tag to never clobber a direct record with a derived one.
    derivedFrom: 'direct',
    gsi3pk: GSIKeyBuilder.attendanceDate(tenantId, schoolId, date),
    gsi3sk: `SCH_ATTEND#${studentId}`,
    gsi2pk: GSIKeyBuilder.attendanceStudent(tenantId, studentId),
    gsi2sk: `SCH_ATTEND#${date}`,
    ...data,
  };
}
