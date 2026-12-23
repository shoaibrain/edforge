/**
 * Dashboard DTOs
 *
 * Response types for the aggregated dashboard overview endpoint.
 */

import type { DailyAttendanceSummaryDto, DashboardOverviewFamilyCount } from '@aibrains/shared-types';

export const DASHBOARD_INCLUDES = ['trend', 'alerts', 'marksLeft', 'setup', 'families'] as const;
export type DashboardInclude = (typeof DASHBOARD_INCLUDES)[number];

export interface DashboardEnrollmentSummary {
  totalEnrolled: number;
  byGradeLevel: Record<string, number>;
  byStatus: Record<string, number>;
  recentEnrollments: number;
  recentWithdrawals: number;
}

export interface DashboardAttendanceSummary {
  date: string;
  totalStudents: number;
  totalRecorded: number;
  present: number;
  absent: number;
  late: number;
  excused: number;
  halfDay: number;
  remote: number;
  /** Attended ÷ students marked (#1789); null when nobody is marked. */
  attendanceRate: number | null;
  /** Students marked ÷ enrolled; absent when enrolment could not be read. */
  coveragePct?: number;
  unknownStatusRecords?: number;
}

/** The first-day setup steps, in the order a new school does them. */
export const SETUP_STEPS = ['schoolProfile', 'gradeLevels', 'academicYear', 'sections', 'staff', 'students', 'fees', 'attendance'] as const;
export type SetupStepKey = (typeof SETUP_STEPS)[number];

export interface DashboardSetupStep {
  key: SetupStepKey;
  /** null when the check could not be made (a read failed or stopped early). */
  done: boolean | null;
}

export interface DashboardSetup {
  steps: DashboardSetupStep[];
  doneCount: number;
  /** Every step is done; false while any step is not done or unknown. */
  complete: boolean;
}

export interface DashboardOverviewDto {
  schoolId: string;
  academicYearId: string;
  date: string;

  /** Enrollment summary for the academic year */
  enrollment: DashboardEnrollmentSummary;

  /** Number of active sections for the school */
  activeSectionsCount: number;

  /** Today's attendance summary */
  attendance: DashboardAttendanceSummary | null;

  /** include=trend: what GET /academics/attendance/trend returns for the 30 days to `date`. */
  attendanceTrend?: DailyAttendanceSummaryDto[];

  /** include=alerts: the at-risk total GET /academics/attendance/alerts reports for the 90 days to `date`; left out when that read is partial or fails. */
  alertCount?: number;

  /** include=setup: the first-day setup steps (school-wide callers only). */
  setup?: DashboardSetup;

  /** include=marksLeft (#1612, flag acadClassroomMarksLeft, needs exams:view): marks still to enter per classroom for the year's open exams; left out when a read fails. */
  marksLeft?: DashboardMarksLeft;

  /**
   * include=families (#2404, flag acadFamilyCount, school-wide callers only): households with a child
   * enrolled on `date` in the year. Two enrolled students are one household
   * when they share an active family group or a Contact that is more than an
   * emergency contact; a student linked to nobody is a household of one. Left
   * out when a read fails.
   */
  familyCount?: DashboardOverviewFamilyCount['familyCount'];

  /** Internal: whether this response was served from cache */
  _cached: boolean;
}

export interface DashboardMarksLeftRow {
  examId: string;
  examName: string;
  examStatus: string;
  examCourseId: string;
  sectionId: string;
  sectionName?: string;
  courseId: string;
  courseName?: string;
  gradeLevel?: string;
  primaryTeacherId?: string;
  primaryTeacherName?: string;
  expected: number;
  entered: number;
  marksLeft: number;
}

export interface DashboardMarksLeft {
  /** The open exams counted: scheduled, in progress or closed, of the overview's year. */
  examIds: string[];
  total: number;
  /** One row per classroom and open exam that has a paper for the classroom's course; most marks left first. */
  sections: DashboardMarksLeftRow[];
}
