import {
  GENERIC_MONTHLY_ATTENDANCE,
  IEMIS_NPL_MONTHLY_ATTENDANCE,
  monthlyAttendanceTemplateFor,
  renderMonthlyAttendanceCsv,
} from './reporting-templates';
import { FLASH_I_COLUMNS } from '../external-reporting/templates';

describe('monthly attendance template by archetype (ACAD-7.B04)', () => {
  it('PABSON reports in the IEMIS layout; GENERIC and unknown archetypes in the generic one', () => {
    expect(monthlyAttendanceTemplateFor('PABSON')).toBe(IEMIS_NPL_MONTHLY_ATTENDANCE);
    expect(monthlyAttendanceTemplateFor('GENERIC')).toBe(GENERIC_MONTHLY_ATTENDANCE);
    expect(monthlyAttendanceTemplateFor('CBSE_IN')).toBe(GENERIC_MONTHLY_ATTENDANCE);
    expect(monthlyAttendanceTemplateFor(undefined)).toBe(GENERIC_MONTHLY_ATTENDANCE);
  });

  it('reuses the Flash I header names for the identity columns', () => {
    const flash = new Set(FLASH_I_COLUMNS.map((c) => c.header));
    for (const h of ['school_iemis_code', 'student_iemis_id', 'grade_level']) {
      expect(flash.has(h)).toBe(true);
      expect(IEMIS_NPL_MONTHLY_ATTENDANCE.columns.map((c) => c.header)).toContain(h);
    }
  });

  it('renders the template with quoting and the month and school code on every line', () => {
    const csv = renderMonthlyAttendanceCsv(IEMIS_NPL_MONTHLY_ATTENDANCE, {
      calendarMonth: '2083-07', schoolReportingCode: '12345',
      rows: [
        { reportingId: 'E-1', studentName: 'Sita, B', reportingGradeLevel: 'PPC', iemisAttendanceDays: 20, absentDays: 2, schoolDays: 25 },
        { reportingId: '', studentName: 'Ram "Hari"', reportingGradeLevel: '4', iemisAttendanceDays: 0, absentDays: 0, schoolDays: 13 },
      ],
    });
    expect(csv.split('\r\n')).toEqual([
      'school_iemis_code,month_bs,student_iemis_id,student_name,grade_level,total_attendance_days,absent_days,school_days',
      '12345,2083-07,E-1,"Sita, B",PPC,20,2,25',
      '12345,2083-07,,"Ram ""Hari""",4,0,0,13',
      '',
    ]);
  });

  it('neutralises text a spreadsheet would run as a formula; numbers are left as they are', () => {
    const csv = renderMonthlyAttendanceCsv(GENERIC_MONTHLY_ATTENDANCE, {
      calendarMonth: '2026-11',
      rows: ['=1+1', '+1', '-2', '@SUM(A1)', 'Asha'].map((studentName) => ({ studentId: 's', studentName, presentDays: -1 })),
    });
    expect(csv.split('\r\n').slice(1, -1).map((line) => line.split(',')[2])).toEqual(["'=1+1", "'+1", "'-2", "'@SUM(A1)", 'Asha']);
    expect(csv.split('\r\n')[1].split(',')[4]).toBe('-1');
    expect(renderMonthlyAttendanceCsv(GENERIC_MONTHLY_ATTENDANCE, { calendarMonth: '2026-11', rows: [{ studentName: '=HYPERLINK("x")' }] }))
      .toContain(`"'=HYPERLINK(""x"")"`);
  });
});
