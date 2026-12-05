import {
  employmentStatusSchema,
  employmentTypeSchema,
  staffAccessStatusSchema,
  type StaffAccessStatus,
  type StaffSummaryDto,
} from '@aibrains/shared-types';
import { ENDED_EMPLOYMENT } from './staff-lifecycle.service';

const zeros = <K extends string>(keys: readonly K[]): Record<K, number> => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/**
 * CORE-7.B05 (UX-01, UX-05, UX-10) — the directory KPIs for a school: one
 * count per staff member, by employment status, employment type and access
 * status, every key present. Access statuses count people on staff only
 * (#1612): someone whose employment has ended is not someone who can't sign in.
 */
export function staffSummary(
  schoolId: string,
  staff: Array<{ employmentStatus?: string; employmentType?: string; accessStatus?: StaffAccessStatus }>,
): StaffSummaryDto {
  const summary: StaffSummaryDto = {
    schoolId,
    total: staff.length,
    byEmploymentStatus: zeros(employmentStatusSchema.options),
    byEmploymentType: zeros(employmentTypeSchema.options),
    byAccessStatus: zeros(staffAccessStatusSchema.options),
    byAccessStatusScope: 'on_staff',
  };
  const bump = <K extends string>(counts: Record<K, number>, key: string | undefined) => {
    if (key && key in counts) counts[key as K] += 1;
  };
  for (const s of staff) {
    bump(summary.byEmploymentStatus, s.employmentStatus);
    bump(summary.byEmploymentType, s.employmentType);
    if (!(ENDED_EMPLOYMENT as ReadonlySet<string>).has(s.employmentStatus ?? '')) bump(summary.byAccessStatus, s.accessStatus ?? 'none');
  }
  return summary;
}
