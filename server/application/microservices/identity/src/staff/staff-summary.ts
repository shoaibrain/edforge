import {
  employmentStatusSchema,
  employmentTypeSchema,
  staffAccessStatusSchema,
  staffRoleSchema,
  type StaffAccessStatus,
  type StaffSummaryDto,
} from '@aibrains/shared-types';
import { ENDED_EMPLOYMENT } from './staff-lifecycle.service';

const zeros = <K extends string>(keys: readonly K[]): Record<K, number> => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

type Placement = { role?: string; departmentId?: string; departmentName?: string };
type DepartmentCount = NonNullable<StaffSummaryDto['byDepartment']>[number];

/**
 * CORE-7.B05 (UX-01, UX-05, UX-10) — the directory KPIs for a school: one
 * count per staff member, by employment status, employment type and access
 * status, every key present. Access statuses count people on staff only
 * (#1612): someone whose employment has ended is not someone who can't sign in.
 *
 * #1550 — by role and by department, split on staff / employment ended. Role
 * and department are the ones at this school: the active assignment row
 * there, else the embedded assignment there, else the staff member's own.
 */
export function staffSummary(
  schoolId: string,
  staff: Array<Placement & {
    employmentStatus?: string;
    employmentType?: string;
    accessStatus?: StaffAccessStatus;
    schoolAssignments?: Array<Placement & { schoolId: string; endDate?: string }>;
    assignment?: Placement;
  }>,
): StaffSummaryDto {
  const byRole = Object.fromEntries(staffRoleSchema.options.map((r) => [r, { active: 0, inactive: 0 }])) as NonNullable<StaffSummaryDto['byRole']>;
  const departments = new Map<string | null, DepartmentCount>();
  const summary: StaffSummaryDto = {
    schoolId,
    total: staff.length,
    byEmploymentStatus: zeros(employmentStatusSchema.options),
    byEmploymentType: zeros(employmentTypeSchema.options),
    byAccessStatus: zeros(staffAccessStatusSchema.options),
    byAccessStatusScope: 'on_staff',
    byRole,
  };
  const bump = <K extends string>(counts: Record<K, number>, key: string | undefined) => {
    if (key && key in counts) counts[key as K] += 1;
  };
  for (const s of staff) {
    const onStaff = !(ENDED_EMPLOYMENT as ReadonlySet<string>).has(s.employmentStatus ?? '');
    const split = onStaff ? 'active' : 'inactive';
    bump(summary.byEmploymentStatus, s.employmentStatus);
    bump(summary.byEmploymentType, s.employmentType);
    if (onStaff) bump(summary.byAccessStatus, s.accessStatus ?? 'none');

    const here = s.assignment ?? s.schoolAssignments?.find((a) => a.schoolId === schoolId && !a.endDate);
    const role = here?.role ?? s.role;
    if (role && role in byRole) byRole[role as keyof typeof byRole][split] += 1;

    const department = here?.departmentId ? here : s;
    const departmentId = department.departmentId || null;
    let bucket = departments.get(departmentId);
    if (!bucket) departments.set(departmentId, (bucket = { departmentId, departmentName: null, active: 0, inactive: 0 }));
    if (departmentId && !bucket.departmentName && department.departmentName) bucket.departmentName = department.departmentName;
    bucket[split] += 1;
  }
  const rank = (d: DepartmentCount) => (d.departmentId === null ? 2 : d.departmentName === null ? 1 : 0);
  summary.byDepartment = [...departments.values()].sort((a, b) =>
    rank(a) - rank(b) || (a.departmentName ?? '').localeCompare(b.departmentName ?? '') || (a.departmentId ?? '').localeCompare(b.departmentId ?? ''));
  return summary;
}
