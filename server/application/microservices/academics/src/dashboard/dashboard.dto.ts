/**
 * Dashboard DTOs
 *
 * Response types for the aggregated dashboard overview endpoint.
 */

import type { DailyAttendanceSummaryDto } from '@aibrains/shared-types';

export const DASHBOARD_INCLUDES = ['trend', 'alerts', 'marksLeft'] as const;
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

  /** include=marksLeft (#1612, flag acadClassroomMarksLeft, needs exams:view): marks still to enter per classroom for the year's open exams; left out when a read fails. */
  marksLeft?: DashboardMarksLeft;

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
