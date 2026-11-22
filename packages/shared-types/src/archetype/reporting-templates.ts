/**
 * ACAD-7.B04 (#1250.4; ADR-10) — the monthly attendance return each archetype
 * reports in. The page asks for `format=auto` and never names a reporting
 * body; the platform picks the template from the school's archetype here,
 * keyed by `ActiveArchetype` so a new governance body without an entry fails
 * at compile time.
 *
 * The PABSON headers reuse the CEHRD Flash I/II column names checked in under
 * `external-reporting/templates` where one exists (school_iemis_code,
 * student_iemis_id, grade_level, total_attendance_days); the month, absence and
 * school-day columns have no Flash counterpart and need the owner's
 * confirmation of the body's monthly layout.
 */
import type { ActiveArchetype } from '../schemas/identity/tenant.schema';

export type MonthlyAttendanceField =
  | 'schoolReportingCode'
  | 'calendarMonth'
  | 'studentId'
  | 'reportingId'
  | 'studentName'
  | 'gradeLevel'
  | 'reportingGradeLevel'
  | 'presentDays'
  | 'absentDays'
  | 'excusedDays'
  | 'schoolDays'
  | 'totalSchoolDays';

export interface MonthlyAttendanceTemplate {
  templateId: string;
  columns: ReadonlyArray<{ header: string; field: MonthlyAttendanceField }>;
}

export const IEMIS_NPL_MONTHLY_ATTENDANCE: MonthlyAttendanceTemplate = {
  templateId: 'IEMIS_NPL_MONTHLY_ATTENDANCE',
  columns: [
    { header: 'school_iemis_code', field: 'schoolReportingCode' },
    { header: 'month_bs', field: 'calendarMonth' },
    { header: 'student_iemis_id', field: 'reportingId' },
    { header: 'student_name', field: 'studentName' },
    { header: 'grade_level', field: 'reportingGradeLevel' },
    { header: 'total_attendance_days', field: 'presentDays' },
    { header: 'absent_days', field: 'absentDays' },
    { header: 'school_days', field: 'schoolDays' },
  ],
};

export const GENERIC_MONTHLY_ATTENDANCE: MonthlyAttendanceTemplate = {
  templateId: 'GENERIC_MONTHLY_ATTENDANCE',
  columns: [
    { header: 'month', field: 'calendarMonth' },
    { header: 'student_id', field: 'studentId' },
    { header: 'student_name', field: 'studentName' },
    { header: 'grade', field: 'gradeLevel' },
    { header: 'present_days', field: 'presentDays' },
    { header: 'absent_days', field: 'absentDays' },
    { header: 'excused_days', field: 'excusedDays' },
    { header: 'school_days', field: 'schoolDays' },
    { header: 'recorded_days', field: 'totalSchoolDays' },
  ],
};

export const MONTHLY_ATTENDANCE_TEMPLATE_BY_ARCHETYPE: Record<ActiveArchetype, MonthlyAttendanceTemplate> = {
  PABSON: IEMIS_NPL_MONTHLY_ATTENDANCE,
  GENERIC: GENERIC_MONTHLY_ATTENDANCE,
};

/** The archetype's monthly return; GENERIC when the archetype is unknown or not active. */
export function monthlyAttendanceTemplateFor(archetype: string | null | undefined): MonthlyAttendanceTemplate {
  return MONTHLY_ATTENDANCE_TEMPLATE_BY_ARCHETYPE[archetype as ActiveArchetype] ?? GENERIC_MONTHLY_ATTENDANCE;
}

const csvCell = (v: unknown) => {
  const raw = v === undefined || v === null ? '' : String(v);
  // Text a spreadsheet would run as a formula is prefixed with an apostrophe.
  const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The template's CSV: a header line, then one line per row (RFC 4180 quoting). */
export function renderMonthlyAttendanceCsv(
  template: MonthlyAttendanceTemplate,
  report: { calendarMonth: string; schoolReportingCode?: string; rows: ReadonlyArray<Partial<Record<MonthlyAttendanceField, unknown>>> },
): string {
  const lines = [template.columns.map((c) => csvCell(c.header)).join(',')];
  for (const row of report.rows) {
    lines.push(template.columns.map((c) => csvCell(
      c.field === 'calendarMonth' ? report.calendarMonth : c.field === 'schoolReportingCode' ? report.schoolReportingCode : row[c.field],
    )).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
