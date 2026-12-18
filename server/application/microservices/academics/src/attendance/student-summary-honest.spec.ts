/**
 * W1C-2.5 (#1554) — the per-student attendance summary promotion reads. No
 * marked day is no rate (null, not 0%); a day with classroom marks and no
 * school-day row counts as a school day; the school-day rows are the
 * student's own (GSI2), every page.
 */
import { AttendanceService } from './attendance.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;

function build(dayRows: Array<{ date: string; status: string }>, classroomRows: Array<{ date: string; status: string }>) {
  const day = dayRows.map((r) => ({ tenantId: 't', studentId: 's1', schoolId: 'school-1', entityKey: `SCH_ATTEND#${r.date}#s1`, ...r }));
  const classroom = classroomRows.map((r, i) => ({ tenantId: 't', studentId: 's1', sectionId: `sec-${i}`, ...r }));
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: unknown, index: string, _pk: string, prefix: string) => ({
      items: index === 'GSI2' && prefix === 'SCH_ATTEND#' ? day : index === 'GSI2' && prefix === 'SEC_ATTEND#' ? classroom : [],
      hasMore: false,
    })),
    queryRange: jest.fn(),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), checkStudentInScope: jest.fn().mockResolvedValue(true) };
  return { svc: new AttendanceService(ddb as never, {} as never, {} as never, dataScope as never), ddb };
}

const summary = (svc: AttendanceService) => svc.getStudentAttendanceSummary('s1', 'school-1', 'y1', '2026-04-14', '2027-03-31', ctx, 'Asha Rai');

describe('getStudentAttendanceSummary (W1C-2.5, #1554)', () => {
  it('no marked day in the range is no rate: null, not 0%', async () => {
    const { svc } = build([], []);
    await expect(summary(svc)).resolves.toMatchObject({ totalDays: 0, present: 0, absent: 0, attendanceRate: null });
  });

  it('classroom-only days count: attended any classroom is present, all-excused is excused, otherwise absent', async () => {
    const { svc } = build([], [
      { date: '2026-05-01', status: 'present' }, { date: '2026-05-01', status: 'absent' },
      { date: '2026-05-02', status: 'late' },
      { date: '2026-05-03', status: 'excused' },
      { date: '2026-05-04', status: 'absent' }, { date: '2026-05-04', status: 'excused' },
      { date: '2027-06-01', status: 'present' },
    ]);
    await expect(summary(svc)).resolves.toMatchObject({ totalDays: 4, present: 2, excused: 1, absent: 1, late: 1, attendanceRate: 50 });
  });

  it('#1891 lists the absent days, from school-day rows and classroom-only days, ascending', async () => {
    const { svc } = build(
      [{ date: '2026-05-06', status: 'absent' }, { date: '2026-05-01', status: 'present' }],
      [{ date: '2026-05-04', status: 'absent' }, { date: '2026-05-03', status: 'excused' }, { date: '2026-05-06', status: 'present' }],
    );
    expect((await summary(svc)).absentDates).toEqual(['2026-05-04', '2026-05-06']);
  });

  it('a day with a school-day row is counted once, from that row, and classroom marks only overlay it', async () => {
    const { svc } = build(
      [{ date: '2026-05-01', status: 'present' }, { date: '2026-05-02', status: 'absent' }, { date: '2026-03-01', status: 'present' }],
      [{ date: '2026-05-01', status: 'late' }, { date: '2026-05-02', status: 'present' }, { date: '2026-05-05', status: 'present' }],
    );
    await expect(summary(svc)).resolves.toMatchObject({ totalDays: 3, present: 2, absent: 1, late: 1 });
    expect((await summary(svc)).attendanceRate).toBeCloseTo(66.67, 2);
  });

  it('reads the student\'s own school-day rows on GSI2, not a tenant-wide range', async () => {
    const { svc, ddb } = build([{ date: '2026-05-01', status: 'present' }], []);
    await summary(svc);
    expect(ddb.queryRange).not.toHaveBeenCalled();
    expect(ddb.queryGSI).toHaveBeenCalledWith(expect.anything(), 'GSI2', expect.any(String), 'SCH_ATTEND#', 'begins_with',
      undefined, undefined, undefined, expect.any(Number), true, undefined);
  });
});
