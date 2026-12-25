import type { SchoolRole } from '@aibrains/shared-types';
import { localIsoDate } from '@app/common-utils';

export type PresenceBand = 'today' | 'week' | 'older' | 'never';

/** The People design's activity word (W-13): On now, Earlier today, Yesterday, Not recently. */
export type ActivityBand = 'now' | 'today' | 'yesterday' | 'earlier';

export interface PresenceItem {
  userId: string;
  lastSeenAt?: string;
  band: PresenceBand;
  /** Only the band is given, never a time: any non-leader view of another user. */
  coarse?: boolean;
  /** While acadCoarseActivity is on: the activity word, by the school's calendar day. */
  activityBand?: ActivityBand;
}

const DAY_MS = 86_400_000;
const LEADERS: readonly string[] = ['Principal', 'VicePrincipal'];
const PORTAL: readonly string[] = ['Parent', 'Student'];
/** A bus aide has no colleague directory, so holding only TransportCrew (beside portal roles) shows no presence. */
const NO_PRESENCE_VIEW: readonly string[] = [...PORTAL, 'TransportCrew', 'Librarian', 'Support'];

export function presenceBand(lastSeenAt: string | undefined, nowMs: number): PresenceBand {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
  if (!Number.isFinite(seen)) return 'never';
  const age = nowMs - seen;
  if (age < DAY_MS) return 'today';
  return age < 7 * DAY_MS ? 'week' : 'older';
}

/** Matches the shell's ONLINE_WINDOW_MS; longer than the 90 s heartbeat throttle (PRESENCE_MIN_INTERVAL_MS). */
export const ON_NOW_WINDOW_MS = 3 * 60_000;

/**
 * "today" and "yesterday" are calendar days in the tenant's timezone (UTC
 * when unset); a person never seen reads "earlier".
 */
export function activityBand(lastSeenAt: string | undefined, nowMs: number, timeZone?: string): ActivityBand {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
  if (!Number.isFinite(seen)) return 'earlier';
  if (nowMs - seen < ON_NOW_WINDOW_MS) return 'now';
  const day = localIsoDate(timeZone, new Date(seen));
  if (day === localIsoDate(timeZone, new Date(nowMs))) return 'today';
  return day === localIsoDate(timeZone, new Date(nowMs - DAY_MS)) ? 'yesterday' : 'earlier';
}

export interface SchoolMember {
  userId: string;
  schoolId: string;
  roles: readonly (SchoolRole | string)[];
}

/**
 * Who a signed-in non-admin may see, per school they hold a role at, and how
 * exactly: a principal or vice principal sees everyone at that school
 * (exact); any other staff role sees the school's staff (coarsely — a band,
 * never a time; colleagues who hid themselves are left out). A Teacher also
 * sees the parents and students they ask for by id (`requested`), coarsely.
 * Parents and students see no one. A user who hid themselves stays visible to
 * leaders only, parents and students included. `requested` narrows what anyone sees.
 */
export function visibleUsers(
  callerId: string,
  callerRoles: ReadonlyMap<string, readonly string[]>,
  members: readonly SchoolMember[],
  hidden: ReadonlySet<string>,
  requested?: ReadonlySet<string>,
): Map<string, 'exact' | 'coarse'> {
  const out = new Map<string, 'exact' | 'coarse'>();
  for (const m of members) {
    if (m.userId === callerId) continue;
    if (requested && !requested.has(m.userId)) continue;
    const mine = callerRoles.get(m.schoolId);
    if (!mine) continue;
    const leader = mine.some((r) => LEADERS.includes(r));
    const staff = mine.some((r) => !NO_PRESENCE_VIEW.includes(r));
    if (!staff) continue;
    const memberIsStaff = m.roles.some((r) => !PORTAL.includes(r));
    if (leader || memberIsStaff) {
      if (!leader && hidden.has(m.userId)) continue;
      if (leader) {
        out.set(m.userId, 'exact');
      } else if (out.get(m.userId) !== 'exact') {
        out.set(m.userId, 'coarse');
      }
    } else if (requested && mine.includes('Teacher') && !hidden.has(m.userId) && !out.has(m.userId)) {
      out.set(m.userId, 'coarse');
    }
  }
  return out;
}
