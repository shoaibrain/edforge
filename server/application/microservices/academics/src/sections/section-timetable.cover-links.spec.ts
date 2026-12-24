/** #2392 — the timetable read shows an accepted cover offer (a dated cover link) as its period's cover, while `acadCoverOffers` is on. */
import { SectionTimetableService, buildTimetablePeriods } from './section-timetable.service';
import { parseShiftDay } from '../common/services/identity-client.service';
import { CoverKeys } from './cover-offer.entity';

const SCHOOL = '00000000-0000-4000-8000-000000000001';
const TUE = '2026-12-08';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const base = { entityType: 'SECTION', isActive: true, schoolId: SCHOOL, courseId: 'c', academicYearId: 'y' };
const english = {
  ...base, sectionId: 'C', sectionName: 'English 8A', courseName: 'English', primaryTeacherId: 'x',
  staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }],
  meetings: [{ dayOfWeek: 2, classPeriodId: 'P1' }, { dayOfWeek: 2, classPeriodId: 'P3' }],
};
const bell = parseShiftDay({
  isInstructionalDay: true,
  bell: {
    bellScheduleId: 'b', name: 'Regular', dayType: 'regular', source: 'effective_default',
    periods: [
      { classPeriodId: 'P1', name: 'First', startTime: '10:00', endTime: '10:45', order: 1 },
      { classPeriodId: 'P3', name: 'Third', startTime: '11:45', endTime: '12:30', order: 3 },
    ],
  },
});
const link = { entityType: 'COVER_LINK', staffId: 'sub', staffName: 'Sub Teacher', sectionId: 'C', classPeriodId: 'P3', absentStaffId: 'x' };

function make(ownStaffId: string) {
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(),
    queryGSI: jest.fn(async () => ({ items: [english], hasMore: false })),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: prefix === CoverKeys.linkPrefix(SCHOOL, TUE) ? [link] : [], hasMore: false })),
    batchGetItems: jest.fn(async () => []),
  };
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: ownStaffId, failed: false }),
    getShiftDay: jest.fn(async () => bell),
    listApprovedLeave: jest.fn(async () => ({ rows: [], truncated: false })),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL }), isSectionInScope: () => true };
  const svc = new SectionTimetableService(dynamo as any, identity as any, dataScope as any, { schoolDays: jest.fn() } as any);
  return { svc, dynamo };
}

describe('timetable with cover links (#2392)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: 'on' } }); };

  it('the substitute sees only the period they cover, with the absent teacher named', async () => {
    on();
    const { svc } = make('sub');
    const out = await svc.timetable({ schoolId: SCHOOL, view: 'timetable', date: TUE, teacher: 'me' }, ctx);
    expect(out.periods.map((p) => [p.sectionId, p.classPeriodId, p.cover])).toEqual([
      ['C', 'P3', { substituteStaffId: 'sub', substituteName: 'Sub Teacher', absentStaffId: 'x' }],
    ]);
  });

  it('the whole-school day shows the cover on that period only, and counts it in the teacher load', async () => {
    on();
    const { svc } = make('vp');
    const out = await svc.timetable({ schoolId: SCHOOL, view: 'timetable', date: TUE, scope: 'school' }, ctx);
    expect(out.periods.map((p) => [p.classPeriodId, p.cover?.substituteStaffId ?? null, p.coverNeeded ?? null])).toEqual([['P1', null, null], ['P3', 'sub', null]]);
    expect(out.teacherLoad).toEqual([
      { staffId: 'sub', name: 'Sub Teacher', periods: 0, covering: 1 },
      { staffId: 'x', periods: 1, covering: 0 },
    ]);
  });

  it('switch off: links are not read and the timetable is as before', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: {} });
    const { svc, dynamo } = make('sub');
    const out = await svc.timetable({ schoolId: SCHOOL, view: 'timetable', date: TUE, teacher: 'me' }, ctx);
    expect(out.periods).toEqual([]);
    expect(dynamo.query).not.toHaveBeenCalled();
  });

  it('a cover link wins over the leave-based "needs cover" for its period only', () => {
    const periods = buildTimetablePeriods({
      date: TUE, day: bell, schoolWeek: [], sections: [english as any], subject: { school: true },
      leave: [{ staffId: 'x', startDate: TUE, endDate: TUE }],
      coverLinks: [link],
    });
    expect(periods.map((p) => [p.classPeriodId, p.cover?.substituteStaffId ?? null, p.coverNeeded?.absentStaffId ?? null])).toEqual([['P1', null, 'x'], ['P3', 'sub', null]]);
  });
});
