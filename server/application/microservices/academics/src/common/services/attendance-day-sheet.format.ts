/**
 * The stored shape of an attendance day sheet and its date mark, shared by the
 * service and `scripts/operations/attendance-day-sheets.ts`. No imports beyond
 * Node, so the script can load it.
 *
 * Raise `SHEET_FORMAT` when the stored fields change, and when redeploying after
 * a rollback to code that did not write marks.
 */
import { gunzipSync, gzipSync } from 'zlib';
import type { SchoolAttendance } from '../entities/school-attendance.entity';

export const SHEET_FORMAT = 1;
/** Longer than the longest function run (300 s), so no write is still in flight. */
export const QUIET_MS = 15 * 60_000;
const MAX_DATA_BYTES = 380_000;

export const dayMarkKey = (date: string): string => `ATTDAYMARK#${date}`;
export const daySheetKey = (schoolId: string, date: string): string => `ATTDAYSHEET#${schoolId}#${date}`;

export interface DayMark { entityKey: string; seq: number; markToken: string; changedAt: string }
export interface DaySheet {
  entityKey: string; date: string; format: number; markSeq: number; markToken: string; builtAt: string; data: Uint8Array;
}

/** The per-row fields a sheet keeps; with `date`, `schoolId` and `entityType` they are `SCHOOL_DAY_FIELDS`. */
export const KEPT = [
  'studentId', 'studentName', 'status', 'halfDay', 'dayWeight', 'derivedFrom', 'academicYearId', 'isActive', 'isTestRecord',
] as const;

export function encodeSheet(rows: readonly SchoolAttendance[]): string {
  const sorted = [...rows].sort((a, b) => a.studentId.localeCompare(b.studentId));
  return JSON.stringify(sorted.map((row) => KEPT.map((field) => row[field as keyof SchoolAttendance] ?? null)));
}

export function decodeSheet(json: string, schoolId: string, date: string): SchoolAttendance[] {
  return (JSON.parse(json) as unknown[][]).map((values) => {
    const row: Record<string, unknown> = { entityType: 'SCHOOL_ATTENDANCE', schoolId, date };
    for (let i = 0; i < KEPT.length; i++) if (values[i] !== null) row[KEPT[i]] = values[i];
    return row as unknown as SchoolAttendance;
  });
}

/** Whether the sheet was built from the date's mark as it is now. */
export function isCurrent(sheet: DaySheet | undefined, mark: DayMark | undefined): sheet is DaySheet {
  return !!sheet && sheet.format === SHEET_FORMAT && sheet.markSeq === (mark?.seq ?? 0) && sheet.markToken === (mark?.markToken ?? '');
}

/** The sheet's stored rows; undefined when the data cannot be unpacked. */
export function sheetContent(sheet: DaySheet): string | undefined {
  try {
    return gunzipSync(sheet.data).toString();
  } catch {
    return undefined;
  }
}

export function isQuiet(mark: DayMark | undefined, at: number): boolean {
  return !mark || at - Date.parse(mark.changedAt) >= QUIET_MS;
}

/** The item to put; undefined when the day is too large to store. `mark` is the one read before the rows. */
export function sheetItem(args: {
  tenantId: string; schoolId: string; date: string; encoded: string; mark: DayMark | undefined; builtAt: number;
}): Record<string, unknown> | undefined {
  const { tenantId, schoolId, date, encoded, mark, builtAt } = args;
  const data = gzipSync(encoded);
  if (data.length > MAX_DATA_BYTES) return undefined;
  return {
    tenantId, entityKey: daySheetKey(schoolId, date), entityType: 'ATTENDANCE_DAY_SHEET',
    schoolId, date, format: SHEET_FORMAT, markSeq: mark?.seq ?? 0, markToken: mark?.markToken ?? '',
    builtAt: new Date(builtAt).toISOString(), data,
  };
}
