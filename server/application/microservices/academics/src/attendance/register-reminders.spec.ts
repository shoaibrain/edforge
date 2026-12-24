/**
 * #2420 — which chosen classrooms still owe their attendance register on a day.
 */
import { localIsoDate } from '@app/common-utils';
import { registersToRemind, registerTeacher, REGISTER_REMINDER_MAX_DAYS_BACK } from './register-reminders';

const T = 'tenant-1';
const S = 'school-1';
const TODAY = localIsoDate('Asia/Kathmandu');
const daysBefore = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const DAY = daysBefore(1);
const ctx = { tenantId: T, userId: 'u-1', jwtToken: 'jwt' } as never;
const schoolScope = { type: 'school', schoolId: S, role: 'Principal' } as never;

const section = (sectionId: string, over: Record<string, unknown> = {}) => ({
  entityType: 'SECTION', sectionId, schoolId: S, courseId: 'c-1', sectionNumber: '1', sectionName: `7${sectionId}`, courseName: 'Science',
  academicYearId: 'ay-1', primaryTeacherId: `t-${sectionId}`, isActive: true, status: 'active', ...over,
});
const marker = (sectionId: string, studentsRecorded = 30, date = DAY) => ({ entityType: 'SECTION_ATTENDANCE_TAKEN', sectionId, schoolId: S, date, totalStudents: 30, studentsRecorded });

function make(opts: { sections?: unknown[]; markers?: unknown[]; instructional?: boolean; calendarFails?: boolean; markersFail?: boolean; inScope?: (id: string) => boolean } = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    batchGetItems: jest.fn()
      .mockResolvedValueOnce(opts.sections ?? [section('A')])
      .mockImplementationOnce(async () => { if (opts.markersFail) throw new Error('throttled'); return opts.markers ?? []; }),
  };
  const schoolCalendar = {
    range: jest.fn(async (_s: string, q: { from: string }) => {
      if (opts.calendarFails) throw new Error('identity down');
      return { schoolWeek: [0, 1, 2, 3, 4, 5, 6], days: [{ date: q.from, isInstructionalDay: opts.instructional ?? true }] };
    }),
  };
  const deps = {
    dynamoDBClient: ddb as never,
    dataScope: { isSectionInScope: jest.fn((_scope: unknown, id: string) => (opts.inScope ? opts.inScope(id) : true)) },
    identityClient: { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') } as never,
    schoolCalendar: schoolCalendar as never,
    attendanceMode: jest.fn().mockResolvedValue('per_section_granular'),
  };
  return { deps, ddb, schoolCalendar };
}

describe('registersToRemind (#2420)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('a due classroom with no register owes it; the reminder goes to its teacher', async () => {
    const { deps, ddb, schoolCalendar } = make();
    const out = await registersToRemind(deps, S, DAY, ['A'], schoolScope, ctx);
    expect(out).toEqual([{ sectionId: 'A', status: 'owed', classroom: '7A · Science', teacherId: 't-A', isToday: false }]);
    expect(schoolCalendar.range).toHaveBeenCalledWith(S, { from: DAY, to: DAY }, ctx);
    expect(ddb.batchGetItems.mock.calls[0][1]).toEqual([{ tenantId: T, entityKey: `SECTION#${S}#A` }]);
    expect(ddb.batchGetItems.mock.calls[1][1]).toEqual([{ tenantId: T, entityKey: `SEC_ATTEND_TAKEN#${DAY}#A` }]);
  });

  it('today is allowed and flagged as today', async () => {
    const { deps } = make();
    const out = await registersToRemind(deps, S, TODAY, ['A'], schoolScope, ctx);
    expect(out[0]).toMatchObject({ status: 'owed', isToday: true });
  });

  it('a register with students recorded is already taken; an empty marker still owes it', async () => {
    const { deps } = make({ sections: [section('A'), section('B')], markers: [marker('A'), marker('B', 0)] });
    const out = await registersToRemind(deps, S, DAY, ['A', 'B'], schoolScope, ctx);
    expect(out).toEqual([
      { sectionId: 'A', status: 'skipped', why: 'already_taken' },
      expect.objectContaining({ sectionId: 'B', status: 'owed' }),
    ]);
  });

  it('a classroom of another school, out of scope, or missing is not found, and nothing is read for it', async () => {
    const { deps, ddb } = make({ sections: [section('A', { schoolId: 'school-2' }), section('B')], inScope: (id) => id !== 'B' });
    const out = await registersToRemind(deps, S, DAY, ['A', 'B', 'gone'], schoolScope, ctx);
    expect(out).toEqual([
      { sectionId: 'A', status: 'skipped', why: 'not_found' },
      { sectionId: 'B', status: 'skipped', why: 'not_found' },
      { sectionId: 'gone', status: 'skipped', why: 'not_found' },
    ]);
    expect(ddb.batchGetItems).toHaveBeenCalledTimes(1);
  });

  it('a closed or deleted classroom does not owe a register', async () => {
    const { deps } = make({ sections: [section('A', { status: 'closed' }), section('B', { isActive: false })] });
    const out = await registersToRemind(deps, S, DAY, ['A', 'B'], schoolScope, ctx);
    expect(out).toEqual([
      { sectionId: 'A', status: 'skipped', why: 'not_due' },
      { sectionId: 'B', status: 'skipped', why: 'not_due' },
    ]);
  });

  it('a classroom made after the day does not owe it', async () => {
    const { deps } = make({ sections: [section('A', { createdAt: `${TODAY}T08:00:00Z` })] });
    const out = await registersToRemind(deps, S, DAY, ['A'], schoolScope, ctx);
    expect(out).toEqual([{ sectionId: 'A', status: 'skipped', why: 'not_due' }]);
  });

  it('a non-school day owes nothing, with no section read', async () => {
    const { deps, ddb } = make({ instructional: false });
    const out = await registersToRemind(deps, S, DAY, ['A', 'B'], schoolScope, ctx);
    expect(out).toEqual([
      { sectionId: 'A', status: 'skipped', why: 'not_due' },
      { sectionId: 'B', status: 'skipped', why: 'not_due' },
    ]);
    expect(ddb.batchGetItems).not.toHaveBeenCalled();
  });

  it('no teacher on the day: skipped', async () => {
    const { deps } = make({ sections: [section('A', { primaryTeacherId: undefined })] });
    const out = await registersToRemind(deps, S, DAY, ['A'], schoolScope, ctx);
    expect(out).toEqual([{ sectionId: 'A', status: 'skipped', why: 'no_teacher' }]);
  });

  it.each([
    ['a future day', () => daysBefore(-1)],
    [`more than ${REGISTER_REMINDER_MAX_DAYS_BACK} days back`, () => daysBefore(REGISTER_REMINDER_MAX_DAYS_BACK + 1)],
    ['an impossible date', () => '2026-13-45'],
  ])('400 NUDGE_INVALID for %s, before any read', async (_n, date) => {
    const { deps, ddb, schoolCalendar } = make();
    await expect(registersToRemind(deps, S, date(), ['A'], schoolScope, ctx)).rejects.toMatchObject({ status: 400, response: { code: 'NUDGE_INVALID' } });
    expect(schoolCalendar.range).not.toHaveBeenCalled();
    expect(ddb.batchGetItems).not.toHaveBeenCalled();
  });

  it(`${REGISTER_REMINDER_MAX_DAYS_BACK} days back is still allowed`, async () => {
    const { deps } = make();
    await expect(registersToRemind(deps, S, daysBefore(REGISTER_REMINDER_MAX_DAYS_BACK), ['A'], schoolScope, ctx)).resolves.toHaveLength(1);
  });

  it('a failed calendar read is 503, never a guess', async () => {
    const { deps } = make({ calendarFails: true });
    await expect(registersToRemind(deps, S, DAY, ['A'], schoolScope, ctx)).rejects.toMatchObject({ status: 503, response: { code: 'NUDGE_ATTENDANCE_UNAVAILABLE' } });
  });

  it('a failed register read is 503, never "not taken"', async () => {
    const { deps } = make({ markersFail: true });
    await expect(registersToRemind(deps, S, DAY, ['A'], schoolScope, ctx)).rejects.toMatchObject({ status: 503, response: { code: 'NUDGE_ATTENDANCE_UNAVAILABLE' } });
  });
});

describe('registerTeacher', () => {
  it('is the teacher of record on the day, from history when the class changed hands', () => {
    const s = section('A', {
      primaryTeacherId: 't-new',
      staff: [{ staffId: 't-new', classroomPosition: 'TeacherOfRecord', beginDate: TODAY }],
      staffHistory: [{ staffId: 't-old', classroomPosition: 'TeacherOfRecord', beginDate: '2026-01-01', endDate: daysBefore(1) }],
    });
    expect(registerTeacher(s as never, DAY)).toBe('t-old');
    expect(registerTeacher(s as never, TODAY)).toBe('t-new');
  });

  it('falls back to the classroom primary teacher', () => {
    expect(registerTeacher(section('A', { staff: [] }) as never, DAY)).toBe('t-A');
  });
});
