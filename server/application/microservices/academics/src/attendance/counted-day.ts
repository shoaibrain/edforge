/**
 * What a school-day row counts as. The row says `present | excused | absent`;
 * a half day is carried beside it, so every percentage reads the status through
 * here and the school's half-day weight applies.
 */

export interface SchoolDayLike {
  status: string;
  /** Present, and no class saw the student for a whole day. */
  halfDay?: boolean;
  /** #1655: the day-state path's weight; rows from before `halfDay` carry only this. */
  dayWeight?: number;
}

const NOT_AT_SCHOOL = new Set(['absent', 'excused']);

export function isHalfDay(statuses: ReadonlyArray<string>): boolean {
  const attending = statuses.filter((s) => !NOT_AT_SCHOOL.has(s));
  return attending.length > 0 && attending.every((s) => s === 'half_day');
}

export function countedStatus(row: SchoolDayLike): string {
  if (row.status !== 'present') return row.status;
  const half = row.halfDay ?? (row.dayWeight !== undefined && row.dayWeight > 0 && row.dayWeight < 1);
  return half ? 'half_day' : row.status;
}

/**
 * For rows saved before `halfDay` was recorded: reads it off the classroom
 * marks. A directly recorded day is its own record and is left as it is.
 */
export function markHalfDays<T extends SchoolDayLike & { date: string; studentId?: string; derivedFrom?: string }>(
  rows: ReadonlyArray<T>,
  marks: ReadonlyArray<{ date: string; studentId?: string; status: string }>,
): T[] {
  const byDay = new Map<string, string[]>();
  const key = (r: { date: string; studentId?: string }) => `${r.date.slice(0, 10)}#${r.studentId ?? ''}`;
  for (const m of marks) byDay.set(key(m), [...(byDay.get(key(m)) ?? []), m.status]);
  return rows.map((r) =>
    r.halfDay === undefined && r.derivedFrom === 'section_attendance' && isHalfDay(byDay.get(key(r)) ?? []) ? { ...r, halfDay: true } : r,
  );
}
