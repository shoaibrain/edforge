/**
 * Which classrooms owe attendance on a day — one rule for the day's
 * completion (overview) and the backlog (#1628 R4B-4).
 *
 * With `acadRegisterSections` on, the register classrooms (every meeting
 * classroom when the school designates none). Otherwise by the school's
 * attendance mode: `daily_presence` follows the register rule,
 * `per_section_granular` every meeting classroom. A non-school day owes none.
 */
import type { AttendancePolicy } from '@aibrains/shared-types';
import { registerDue } from '../common/school-calendar';

export function attendanceDue(
  sections: ReadonlyArray<{ keepsDailyRegister?: boolean; meetsToday?: boolean }>,
  day: { isInstructionalDay?: boolean },
  registerFlagOn: boolean,
  mode: AttendancePolicy | undefined,
): boolean[] | undefined {
  const meeting = sections.map((s) => ({ ...s, meetsToday: day.isInstructionalDay === false ? false : s.meetsToday }));
  if (registerFlagOn) return registerDue(meeting);
  if (!mode) return undefined;
  const due = mode === 'daily_presence' ? registerDue(meeting) : meeting.map((s) => s.meetsToday !== false);
  return due.map((d) => day.isInstructionalDay !== false && d);
}
