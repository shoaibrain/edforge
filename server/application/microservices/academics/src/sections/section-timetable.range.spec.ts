/** #1651 — the ranged timetable pages by days, one occurrence per meeting, portal-safe for a parent. */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { sectionTimetableRangeQuerySchema } from '@aibrains/shared-types';
import { SectionTimetableService } from './section-timetable.service';

const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const period = (sectionId: string) => ({
  order: 1, classPeriodId: 'p1', periodName: 'P1', startTime: '10:00', endTime: '10:45', sectionId, sectionName: sectionId,
  courseName: 'Maths', room: '3', staff: [], cover: { substituteStaffId: 'x', absentStaffId: 'y' }, attendanceTaken: true,
});

function make(scope: any) {
  const svc = new SectionTimetableService({} as any, {} as any, { resolveScope: jest.fn<any>().mockResolvedValue(scope) } as any, {} as any);
  const day = jest.spyOn(svc, 'timetable').mockImplementation(async (q: any) => (
    q.date === '2026-12-12'
      ? { date: q.date, schoolId: SCHOOL, isSchoolDay: false, bell: null, periods: [] }
      : { date: q.date, schoolId: SCHOOL, isSchoolDay: true, bell: null, periods: [period('s1')] }
  ) as any);
  return { svc, day };
}
const query = (o: Record<string, unknown> = {}) =>
  sectionTimetableRangeQuerySchema.parse({ schoolId: SCHOOL, view: 'timetable', from: '2026-12-10', to: '2026-12-16', scope: 'me', ...o });

describe('SectionTimetableService.timetableRange', () => {
  it('a teacher gets their own classes day by day, with the non-school dates named', async () => {
    const { svc, day } = make({ type: 'section' });
    const out = await svc.timetableRange(query(), ctx);
    expect(day).toHaveBeenCalledTimes(7);
    expect(day.mock.calls[0][0]).toMatchObject({ teacher: 'me', date: '2026-12-10' });
    expect(out.items).toHaveLength(6);
    expect(out.items[0]).toMatchObject({ date: '2026-12-10', sectionId: 's1', classPeriodId: 'p1', startTime: '10:00' });
    expect(out.nonSchoolDates).toEqual(['2026-12-12']);
    expect(out.nextCursor).toBeUndefined();
  });

  it('pages by days: limit sets the days per page and the cursor resumes at the next date', async () => {
    const { svc } = make({ type: 'section' });
    const first = await svc.timetableRange(query({ limit: 3 }), ctx);
    expect(first.items.map((i) => i.date)).toEqual(['2026-12-10', '2026-12-11']);
    const second = await svc.timetableRange(query({ limit: 3, cursor: first.nextCursor }), ctx);
    expect(second.items[0].date).toBe('2026-12-13');
  });

  it('a parent gets each linked child’s classes with cover and attendance markers stripped', async () => {
    const { svc, day } = make({ type: 'student', studentIds: ['kid1'] });
    const out = await svc.timetableRange(query({ scope: 'classes', to: '2026-12-10' }), ctx);
    expect(day.mock.calls[0][0]).toMatchObject({ studentId: 'kid1' });
    expect(day.mock.calls[0][2]).toBe('kid1');
    expect(out.items[0]).toMatchObject({ studentId: 'kid1', cover: null, attendanceTaken: null });
  });

  it('whole-school scope needs a school-wide role', async () => {
    const { svc } = make({ type: 'section' });
    await expect(svc.timetableRange(query({ scope: 'school' }), ctx)).rejects.toMatchObject({ response: { code: 'TIMETABLE_SCOPE' } });
  });

  it('rejects an inverted or over-long range', () => {
    expect(sectionTimetableRangeQuerySchema.safeParse({ schoolId: SCHOOL, view: 'timetable', from: '2026-12-16', to: '2026-12-10', scope: 'me' }).success).toBe(false);
    expect(sectionTimetableRangeQuerySchema.safeParse({ schoolId: SCHOOL, view: 'timetable', from: '2026-01-01', to: '2026-12-10', scope: 'me' }).success).toBe(false);
  });
});

describe('a staff member over several days (#2696)', () => {
  const staffId = '33333333-3333-4333-8333-333333333333';
  const ranged = () => query({ scope: undefined, staffId, to: '2026-12-11' });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadLeaveSheetReads: 'on' } }); };

  it('is refused while the switch is off', async () => {
    const { svc, day } = make({ type: 'school' });
    await expect(svc.timetableRange(ranged(), ctx)).rejects.toMatchObject({ response: { code: 'TIMETABLE_STAFF_RANGE_DISABLED' } });
    expect(day).not.toHaveBeenCalled();
  });

  it('reads each day as that staff member', async () => {
    on();
    const { svc, day } = make({ type: 'school' });
    const out = await svc.timetableRange(ranged(), ctx);
    expect(day.mock.calls[0][0]).toMatchObject({ staffId, date: '2026-12-10' });
    expect(day.mock.calls[0][0]).not.toHaveProperty('teacher');
    expect(out.scope).toBe('staff');
  });

  it('is not for a family', async () => {
    on();
    const { svc, day } = make({ type: 'student', studentIds: ['kid1'] });
    await expect(svc.timetableRange(ranged(), ctx)).rejects.toMatchObject({ response: { code: 'TIMETABLE_STAFF_ONLY' } });
    expect(day).not.toHaveBeenCalled();
  });
});
