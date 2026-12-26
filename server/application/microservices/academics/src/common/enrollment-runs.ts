import type { Enrollment } from './entities/enrollment.entity';

/**
 * The enrolment rule of the one-main-school check (#2741), for any enrolment:
 * a live status, from its entry date to its exit date, else to the end of its
 * academic year. A year that cannot be read counts as still running.
 */
const LIVE_STATUSES: ReadonlySet<string> = new Set(['enrolled', 'active', 'suspended']);

export async function enrollmentRunsOn(
  enrollment: Enrollment,
  day: string,
  yearEndDate: (e: Enrollment) => Promise<string | undefined>,
): Promise<boolean> {
  if (!LIVE_STATUSES.has(enrollment.status)) return false;
  if ((enrollment.entryDate ?? enrollment.enrollmentDate) > day) return false;
  const until = enrollment.exitWithdrawDate ?? (await yearEndDate(enrollment));
  return until === undefined || until >= day;
}
