/**
 * Dashboard DTOs
 *
 * Response types for the aggregated dashboard overview endpoint.
 */

import type { DashboardOverviewDto as PublishedOverview } from '@aibrains/shared-types';

export { SETUP_STEPS } from '@aibrains/shared-types';
export type {
  SetupStepKey,
  DashboardEnrollmentSummary,
  DashboardAttendanceSummary,
  DashboardSetupStep,
  DashboardSetup,
  DashboardMarksLeftRow,
  DashboardMarksLeft,
} from '@aibrains/shared-types';

export const DASHBOARD_INCLUDES = ['trend', 'alerts', 'marksLeft', 'setup', 'families'] as const;
export type DashboardInclude = (typeof DASHBOARD_INCLUDES)[number];

export type DashboardOverviewDto = PublishedOverview;
