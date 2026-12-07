/**
 * Dashboard DTOs
 *
 * Response types for the aggregated dashboard overview endpoint.
 */

import type { DailyAttendanceSummaryDto } from '@aibrains/shared-types';

export const DASHBOARD_INCLUDES = ['trend', 'alerts'] as const;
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
  attendanceRate: number;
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

  /** Internal: whether this response was served from cache */
  _cached: boolean;
}
