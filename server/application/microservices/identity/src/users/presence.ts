import type { SchoolRole } from '@aibrains/shared-types';

export type PresenceBand = 'today' | 'week' | 'older' | 'never';

export interface PresenceItem {
  userId: string;
  lastSeenAt?: string;
  band: PresenceBand;
}

const DAY_MS = 86_400_000;
const LEADERS: readonly string[] = ['Principal', 'VicePrincipal'];
const PORTAL: readonly string[] = ['Parent', 'Student'];

export function presenceBand(lastSeenAt: string | undefined, nowMs: number): PresenceBand {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
  if (!Number.isFinite(seen)) return 'never';
  const age = nowMs - seen;
  if (age < DAY_MS) return 'today';
  return age < 7 * DAY_MS ? 'week' : 'older';
}

export interface SchoolMember {
  userId: string;
  schoolId: string;
  roles: readonly (SchoolRole | string)[];
}

/**
 * Who a signed-in non-admin may see, per school they hold a role at: a
 * principal or vice principal sees everyone at that school; any other staff
 * role sees the school's staff (colleagues). Parents and students see no one.
 * A user who switched presence off stays visible to leaders only.
 */
export function visibleUserIds(
  callerId: string,
  callerRoles: ReadonlyMap<string, readonly string[]>,
  members: readonly SchoolMember[],
  hidden: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  for (const m of members) {
    if (m.userId === callerId) continue;
    const mine = callerRoles.get(m.schoolId);
    if (!mine) continue;
    const leader = mine.some((r) => LEADERS.includes(r));
    const staff = mine.some((r) => !PORTAL.includes(r));
    if (!staff) continue;
    const memberIsStaff = m.roles.some((r) => !PORTAL.includes(r));
    if (leader || memberIsStaff) {
      if (!leader && hidden.has(m.userId)) continue;
      out.add(m.userId);
    }
  }
  return out;
}
