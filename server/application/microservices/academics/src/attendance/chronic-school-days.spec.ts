/**
 * #873, #1792 — chronic absence and at-risk alerts measure absences against
 * the school days each student was expected (instructional days in their
 * enrollment span, through today), not the days a register was taken. A day
 * nobody marked is "not known" and never makes a student look fine.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { attendanceAlertsResponseSchema, chronicAbsenceResponseSchema, PLATFORM_ATTENDANCE_COUNTING_POLICY } from '@aibrains/shared-types';
import { AttendanceService } from './attendance.service';
import { expectedAbsenceStanding, measureAbsence } from './absence-measure';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt' } as any;
// 20 school days in November 2026 (weekends off), all in the past.
const schoolDates = Array.from({ length: 28 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
  .filter((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()))
  .slice(0, 20);
const calendarDays = schoolDates.map((date) => ({ date, isInstructionalDay: true }));
const ALL_YEAR = [{ from: '2026-04-14', to: '9999-12-31' }];

type Rec = { studentId: string; date: string; status: string };
function build(opts: {
  calendar?: { range: jest.Mock<any> };
  members: Array<[string, { gradeLevel: string; spans: { from: string; to: string }[] }]>;
  records: Rec[];
}) {
  const svc = new AttendanceService(
    { getClient: jest.fn<any>().mockResolvedValue({}) } as never,
    {} as never,
    { getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu') } as never,
    {} as never,
    undefined,
    opts.calendar as never,
  ) as any;
  svc.countingPolicy = jest.fn<any>().mockResolvedValue(PLATFORM_ATTENDANCE_COUNTING_POLICY);
  svc.yearMembers = jest.fn<any>().mockResolvedValue(new Map(opts.members));
  const byStudent = new Map<string, Rec[]>();
  for (const r of opts.records) byStudent.set(r.studentId, [...(byStudent.get(r.studentId) ?? []), r]);
  svc.schoolDayRecords = jest.fn<any>().mockResolvedValue({ byStudent, partial: false });
  svc.resolveStudentNames = jest.fn<any>().mockResolvedValue(new Map());
  return svc;
}
const calendar = () => ({ range: jest.fn<any>().mockResolvedValue({ instructionalDays: 20, days: calendarDays }) });
const chronic = (svc: any) => svc.getChronicAbsence('sch-1', 'ay-1', '2026-11-01', '2026-11-30', ctx, { limit: 20, offset: 0 });
const alerts = (svc: any) => svc.getAttendanceAlerts('sch-1', 'ay-1', undefined, '2026-11-01', '2026-11-30', ctx, { limit: 20, offset: 0 });

// The issue's fixture: registers taken on only 10 of 20 school days, 3 of them absent.
const halfMarked: Rec[] = schoolDates.slice(0, 10).map((date, i) => ({ studentId: 'stu-1', date, status: i < 3 ? 'absent' : 'present' }));

describe('#1792 absence over expected school days', () => {
  it('measureAbsence: 3 absent of 20 expected, 10 marked → coverage 50%, chronic (15% ≥ 10%)', () => {
    const m = measureAbsence(schoolDates, halfMarked, PLATFORM_ATTENDANCE_COUNTING_POLICY);
    expect(m).toMatchObject({ expectedDays: 20, recordedDays: 10, attended: 7, missed: 3, markedRate: 70, coveragePct: 50 });
    expect(expectedAbsenceStanding(m, PLATFORM_ATTENDANCE_COUNTING_POLICY)).toBe('chronic');
  });

  it('a never-marked student is not known, not fine', () => {
    const m = measureAbsence(schoolDates, [], PLATFORM_ATTENDANCE_COUNTING_POLICY);
    expect(m).toMatchObject({ expectedDays: 20, recordedDays: 0, markedRate: null, coveragePct: 0 });
    expect(expectedAbsenceStanding(m, PLATFORM_ATTENDANCE_COUNTING_POLICY)).toBe('not_known');
  });

  it('chronic report: the half-marked student is listed with coverage 50%; the unmarked one is counted not known', async () => {
    const out = await chronic(build({
      calendar: calendar(),
      members: [['stu-1', { gradeLevel: '5', spans: ALL_YEAR }], ['stu-2', { gradeLevel: '5', spans: ALL_YEAR }]],
      records: halfMarked,
    }));
    expect(out.denominator).toBe('expected');
    expect(out.schoolDays).toBe(20);
    expect(out.items).toEqual([expect.objectContaining({ studentId: 'stu-1', expectedDays: 20, recordedDays: 10, absentDays: 3, coveragePct: 50 })]);
    expect(out.notKnownCount).toBe(1);
    expect(chronicAbsenceResponseSchema.parse(out)).toEqual(out);
  });

  it('a student who left mid-month is measured only over the days they belonged', async () => {
    const out = await chronic(build({
      calendar: calendar(),
      members: [['stu-3', { gradeLevel: '5', spans: [{ from: '2026-04-14', to: schoolDates[9] }] }]],
      records: schoolDates.slice(0, 10).map((date, i) => ({ studentId: 'stu-3', date, status: i < 2 ? 'absent' : 'present' })),
    }));
    expect(out.items).toEqual([expect.objectContaining({ studentId: 'stu-3', expectedDays: 10, absentDays: 2, coveragePct: 100 })]);
  });

  it('falls back to marked days, and says so, when the calendar cannot be read', async () => {
    const out = await chronic(build({
      calendar: { range: jest.fn<any>().mockRejectedValue(new Error('identity unavailable')) },
      members: [['stu-1', { gradeLevel: '5', spans: ALL_YEAR }]],
      records: halfMarked,
    }));
    expect(out.denominator).toBe('recorded');
    expect(out.schoolDays).toBeNull();
    expect(out.items).toEqual([expect.objectContaining({ studentId: 'stu-1', recordedDays: 10, absentDays: 3 })]);
  });

  it('alerts: the unmarked student is counted not known; the marked one carries coverage', async () => {
    const out = await alerts(build({
      calendar: calendar(),
      members: [['stu-1', { gradeLevel: '5', spans: ALL_YEAR }], ['stu-2', { gradeLevel: '5', spans: ALL_YEAR }]],
      records: halfMarked,
    }));
    expect(out.notKnownCount).toBe(1);
    expect(out.alerts).toEqual([expect.objectContaining({ studentId: 'stu-1', attendanceRate: 70, totalDays: 10, expectedDays: 20, coveragePct: 50 })]);
    expect(attendanceAlertsResponseSchema.parse(out)).toEqual(out);
  });
});
