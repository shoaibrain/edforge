/**
 * #1628 R4B-4 — the attendance backlog: the last N school days before today,
 * the classrooms owed attendance on each, less those with a taken marker.
 */
import { attendanceBacklog, backlogWindow } from './attendance-backlog';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as never;
const TODAY = '2026-12-08';

const day = (date: string, isInstructionalDay = true) => ({ date, isInstructionalDay });
const CALENDAR = {
  schoolWeek: [0, 1, 2, 3, 4, 5],
  days: [day('2026-12-01'), day('2026-12-02'), day('2026-12-03'), day('2026-12-04', false), day('2026-12-06'), day('2026-12-07')],
};

const section = (id: string, extra: Record<string, unknown> = {}) => ({
  sectionId: id, courseId: 'c1', isActive: true, sectionName: `Class ${id}`, primaryTeacherId: 'staff-a', primaryTeacherName: 'A', createdAt: '2026-11-01T00:00:00Z', ...extra,
});

function deps(opts: { sections?: any[]; markers?: Array<{ date: string; sectionId: string }>; config?: any; staffId?: string | null; inScope?: (id: string) => boolean } = {}) {
  const batchGetItems = jest.fn(async () => opts.markers ?? []);
  return {
    batchGetItems,
    deps: {
      dynamoDBClient: {
        getClient: jest.fn(async () => ({})),
        queryGSI: jest.fn(async () => ({ items: opts.sections ?? [section('s1'), section('s2', { primaryTeacherId: 'staff-b' })] })),
        batchGetItems,
      },
      dataScope: {
        resolveScope: jest.fn(async () => ({ type: 'school' })),
        isSectionInScope: jest.fn((_s: unknown, id: string) => (opts.inScope ? opts.inScope(id) : true)),
      },
      identityClient: {
        getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu'),
        getSchoolConfiguration: jest.fn(async () => opts.config ?? {}),
        getOwnStaffId: jest.fn(async () => ({ staffId: opts.staffId === undefined ? 'staff-a' : opts.staffId })),
      },
      schoolCalendar: { range: jest.fn(async () => CALENDAR) },
      attendanceMode: jest.fn(async () => 'per_section_granular' as const),
    } as any,
  };
}

describe('attendance backlog', () => {
  beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRegisterSections: 'off' } }); });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it('window defaults to 5 and accepts 1–30 only', () => {
    expect(backlogWindow(undefined)).toBe(5);
    expect(backlogWindow(0)).toBe(5);
    expect(backlogWindow(31)).toBe(5);
    expect(backlogWindow(2.5)).toBe(5);
    expect(backlogWindow(12)).toBe(12);
  });

  it('takes the last N school days before today, skipping the holiday, newest first', async () => {
    const { deps: d } = deps({ config: { attendanceBacklogDays: 3 } });
    const res = await attendanceBacklog(d, 'sch1', { today: TODAY }, ctx);
    expect(res).toMatchObject({ view: 'backlog', windowDays: 3, from: '2026-12-03', to: '2026-12-07' });
    expect(res.days.map((x) => x.date)).toEqual(['2026-12-07', '2026-12-06', '2026-12-03']);
    expect(res.missingCount).toBe(6);
  });

  it('a classroom with a taken marker is not listed', async () => {
    const { deps: d } = deps({ config: { attendanceBacklogDays: 2 }, markers: [{ date: '2026-12-07', sectionId: 's1' }, { date: '2026-12-06', sectionId: 's1' }, { date: '2026-12-06', sectionId: 's2' }] });
    const res = await attendanceBacklog(d, 'sch1', { today: TODAY }, ctx);
    expect(res.days).toEqual([{ date: '2026-12-07', sections: [expect.objectContaining({ sectionId: 's2', sectionName: 'Class s2' })] }]);
    expect(res.missingCount).toBe(1);
  });

  it('teacher=me lists only the classrooms the caller teaches that day', async () => {
    const { deps: d } = deps({ config: { attendanceBacklogDays: 1 } });
    const res = await attendanceBacklog(d, 'sch1', { today: TODAY, teacher: 'me' }, ctx);
    expect(res.days[0].sections.map((s) => s.sectionId)).toEqual(['s1']);
  });

  it('teacher=me with no staff record is empty', async () => {
    const { deps: d, batchGetItems } = deps({ staffId: null });
    const res = await attendanceBacklog(d, 'sch1', { today: TODAY, teacher: 'me' }, ctx);
    expect(res).toMatchObject({ days: [], missingCount: 0, from: null, to: null, windowDays: 5 });
    expect(batchGetItems).not.toHaveBeenCalled();
  });

  it('leaves out classrooms outside the caller scope, closed, or created after the day', async () => {
    const { deps: d } = deps({
      config: { attendanceBacklogDays: 2 },
      sections: [section('s1'), section('s2'), section('s3', { status: 'closed' }), section('s4', { createdAt: '2026-12-07T05:00:00Z' })],
      inScope: (id) => id !== 's2',
    });
    const res = await attendanceBacklog(d, 'sch1', { today: TODAY }, ctx);
    expect(res.days.map((x) => [x.date, x.sections.map((s) => s.sectionId)])).toEqual([['2026-12-07', ['s1', 's4']], ['2026-12-06', ['s1']]]);
  });

  it('#1664: leaves out courseless and inactive rows, keeps a string isActive, and leaves out a closed classroom', async () => {
    const { deps: d } = deps({
      config: { attendanceBacklogDays: 2 },
      sections: [
        section('homeroom', { courseId: undefined }),
        section('inactive', { isActive: false }),
        section('legacy', { isActive: 'true' }),
        section('closed', { status: 'closed', endDate: '2026-12-06' }),
      ],
    });
    const res = await attendanceBacklog(d, 'sch1', { today: TODAY }, ctx);
    expect(res.days.map((x) => [x.date, x.sections.map((s) => s.sectionId)])).toEqual([['2026-12-07', ['legacy']], ['2026-12-06', ['legacy']]]);
  });

  it('a failed marker read is a 503, never an all-missing list', async () => {
    const { deps: d, batchGetItems } = deps();
    batchGetItems.mockRejectedValueOnce(new Error('boom'));
    await expect(attendanceBacklog(d, 'sch1', { today: TODAY }, ctx)).rejects.toMatchObject({ status: 503 });
  });
});
