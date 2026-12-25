import { SectionTimetableService } from './section-timetable.service';

const DATE = '2026-11-02'; // a Monday
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as never;
const room = (sectionId: string, courseName: string, sectionNumber: string, teacher: string) => ({
  entityType: 'SECTION', sectionId, courseId: `c-${sectionId}`, courseName, sectionNumber, gradeLevel: '7', academicYearId: 'y1', isActive: true,
  primaryTeacherId: teacher, staff: [{ staffId: teacher, classroomPosition: 'TeacherOfRecord' }],
  meetings: [{ dayOfWeek: 1, classPeriodId: 'p1' }],
});
const ROOMS = [room('math-b', 'Math', '7B', 't-math'), room('eng-b', 'English', '7B', 't-eng'), room('math-a', 'Math', '7A', 't-other')];

function build(opts: { leader?: boolean; staffId?: string; extra?: object[] } = {}) {
  const identity = {
    getShiftDay: jest.fn().mockResolvedValue({ isInstructionalDay: true, bell: null }),
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: opts.staffId ?? 't-eng' }),
    listApprovedLeave: jest.fn().mockResolvedValue({ rows: [{ staffId: 't-math', substituteStaffId: 't-sub', substituteName: 'S U', startDate: DATE, endDate: DATE }], truncated: false }),
    getTenantTimezone: jest.fn().mockResolvedValue(null),
  };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getSystemClient: jest.fn().mockReturnValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => ROOMS.find((r) => key.endsWith(r.sectionId))),
    queryGSI: jest.fn().mockResolvedValue({ items: [...ROOMS, ...(opts.extra ?? [])] }),
    query: jest.fn().mockResolvedValue({ items: [] }),
    batchGetItems: jest.fn().mockResolvedValue([]),
  };
  const scope = { resolveScope: jest.fn().mockResolvedValue(opts.leader ? { type: 'school' } : { type: 'section', sectionIds: ['eng-b'] }) };
  const service = new SectionTimetableService(ddb as never, identity as never, scope as never, { schoolDays: jest.fn().mockResolvedValue([1]) } as never);
  return { service, identity };
}
const query = { schoolId: 's', view: 'timetable' as const, date: DATE, classOf: 'eng-b' };

describe("a class's day (acadClassDay)", () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassDay: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it("gives a teacher of the class every classroom's periods and who covers, from the names-only leave view", async () => {
    const { service, identity } = build();
    const res = await service.timetable(query, ctx);
    expect(res.periods.map((p) => p.sectionId).sort()).toEqual(['eng-b', 'math-b']);
    expect(res.periods.find((p) => p.sectionId === 'math-b')?.cover).toMatchObject({ substituteStaffId: 't-sub' });
    expect(identity.listApprovedLeave).toHaveBeenCalledWith('s', { from: DATE, to: DATE, view: 'cover' }, ctx);
  });

  it('a leader reads it with the full leave list', async () => {
    const { service, identity } = build({ leader: true });
    await service.timetable(query, ctx);
    expect(identity.listApprovedLeave).toHaveBeenCalledWith('s', { from: DATE, to: DATE }, ctx);
    expect(identity.getOwnStaffId).not.toHaveBeenCalled();
  });

  it('refuses a teacher of another class', async () => {
    const { service } = build({ staffId: 't-other' });
    await expect(service.timetable(query, ctx)).rejects.toMatchObject({ response: { code: 'TIMETABLE_SCOPE' } });
  });

  it('leaves out a closed or removed classroom of the class', async () => {
    const { service } = build({ extra: [
      { ...room('old-b', 'Art', '7B', 't-art'), status: 'closed', endDate: '2026-10-30' },
      { ...room('gone-b', 'Music', '7B', 't-music'), isActive: false },
    ] });
    const res = await service.timetable(query, ctx);
    expect(res.periods.map((p) => p.sectionId).sort()).toEqual(['eng-b', 'math-b']);
  });

  it('is off by default', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { service } = build();
    await expect(service.timetable(query, ctx)).rejects.toMatchObject({ response: { code: 'CLASS_DAY_DISABLED' } });
  });
});
