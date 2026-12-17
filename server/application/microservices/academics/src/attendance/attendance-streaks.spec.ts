/** #1895 — class attendance streaks (the principal's good news). */
import { AttendanceService } from './attendance.service';
import { attendanceStreaks, markedOnTime, type StreakMarker } from './attendance-streaks';

const TZ = 'Asia/Kathmandu';
// Nepal is UTC+05:45: 09:00 local is 03:15Z the same day.
const at = (date: string, utc = '03:15:00') => `${date}T${utc}.000Z`;
const mark = (sectionId: string, date: string, extra: Partial<StreakMarker> = {}): StreakMarker => ({
  sectionId, date, totalStudents: 30, studentsRecorded: 30, takenAt: at(date), courseName: `Class ${sectionId}`, sectionNumber: sectionId, ...extra,
});
const DAYS = ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-13', '2026-12-14'];
const TODAY = '2026-12-14';

describe('markedOnTime (#1895)', () => {
  it('needs every student recorded and the first marking on the day itself in the school time zone', () => {
    expect(markedOnTime(mark('A', '2026-12-10'), TZ)).toBe(true);
    expect(markedOnTime(mark('A', '2026-12-10', { studentsRecorded: 29 }), TZ)).toBe(false);
    expect(markedOnTime(mark('A', '2026-12-10', { totalStudents: 0, studentsRecorded: 0 }), TZ)).toBe(false);
    expect(markedOnTime(mark('A', '2026-12-10', { takenAt: undefined }), TZ)).toBe(false);
    // 2026-12-10T19:00Z is 00:45 on the 11th in Nepal: marked the next day.
    expect(markedOnTime(mark('A', '2026-12-10', { takenAt: at('2026-12-10', '19:00:00') }), TZ)).toBe(false);
    // 2026-12-09T18:30Z is 00:15 on the 10th in Nepal: on the day.
    expect(markedOnTime(mark('A', '2026-12-10', { takenAt: at('2026-12-09', '18:30:00') }), TZ)).toBe(true);
  });
});

describe('attendanceStreaks (#1895)', () => {
  it('counts back over school days only; today not marked yet does not break it', () => {
    const markers = DAYS.slice(0, 5).map((d) => mark('A', d));
    expect(attendanceStreaks(DAYS, markers, TODAY, TZ)).toEqual([
      { sectionId: 'A', sectionNumber: 'A', courseName: 'Class A', days: 5, since: '2026-12-08' },
    ]);
    expect(attendanceStreaks(DAYS, [...markers, mark('A', TODAY)], TODAY, TZ)[0].days).toBe(6);
  });

  it('a missed, partial or backfilled school day breaks it; a single day is no streak', () => {
    const markers = [
      ...DAYS.map((d) => mark('A', d)).filter((m) => m.date !== '2026-12-10'),
      ...DAYS.map((d) => mark('B', d, d === '2026-12-11' ? { studentsRecorded: 10 } : {})),
      ...DAYS.map((d) => mark('C', d, d === '2026-12-13' ? { takenAt: at('2026-12-14') } : {})),
      mark('D', TODAY),
    ];
    expect(attendanceStreaks(DAYS, markers, TODAY, TZ).map((s) => [s.sectionId, s.days, s.since])).toEqual([
      ['A', 3, '2026-12-11'],
      ['B', 2, '2026-12-13'],
    ]);
  });

  it('longest first, at most five, only classrooms in scope', () => {
    const markers = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].flatMap((id, i) => DAYS.slice(i % 3).map((d) => mark(id, d)));
    const out = attendanceStreaks(DAYS, markers, TODAY, TZ, (id) => id !== 'A');
    expect(out).toHaveLength(5);
    expect(out.map((s) => s.sectionId)).not.toContain('A');
    expect(out.map((s) => s.days)).toEqual([...out.map((s) => s.days)].sort((a, b) => b - a));
  });

  it('days after today are ignored', () => {
    expect(attendanceStreaks([...DAYS, '2026-12-15'], DAYS.map((d) => mark('A', d)), TODAY, TZ)[0].days).toBe(6);
  });
});

describe('AttendanceService streaks on the overview (#1895)', () => {
  function build(byDate: Record<string, StreakMarker[]> | Error) {
    const queryGSI = jest.fn(async (_c: unknown, _i: string, pk: string) => {
      if (byDate instanceof Error) throw byDate;
      const date = pk.split('#DATE#')[1];
      return { items: (byDate[date] ?? []).map((m) => ({ ...m, entityType: 'SECTION_ATTENDANCE_TAKEN', schoolId: 'sch-1' })), hasMore: false };
    });
    const scope = { isSectionInScope: (_s: unknown, id: string) => id !== 'hidden' };
    const svc = new AttendanceService({ queryGSI } as never, {} as never, {} as never, scope as never) as any;
    return { svc, queryGSI };
  }
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' };

  it('reads the register markers of each school day on GSI3 and keeps the classrooms in scope', async () => {
    const byDate = Object.fromEntries(DAYS.map((d) => [d, [mark('A', d), mark('hidden', d)]]));
    const { svc, queryGSI } = build(byDate);
    const out = await svc.streaks({}, ctx, 'sch-1', DAYS, TODAY, { type: 'section' }, async () => TZ);
    expect(out).toEqual([{ sectionId: 'A', sectionNumber: 'A', courseName: 'Class A', days: 6, since: '2026-12-08' }]);
    expect(queryGSI).toHaveBeenCalledTimes(DAYS.length);
    expect(queryGSI.mock.calls[0].slice(1, 5)).toEqual(['GSI3', 'TENANT#t#SCHOOL#sch-1#DATE#2026-12-08', 'SEC_ATTEND_TAKEN#', 'begins_with']);
  });

  it('a failed read leaves the streaks out rather than showing none', async () => {
    const { svc } = build(new Error('throttled'));
    expect(await svc.streaks({}, ctx, 'sch-1', DAYS, TODAY, { type: 'school' }, async () => TZ)).toBeUndefined();
  });
});
