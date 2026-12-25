/** R4B-11 (#1627 item 12): `GET /academics/sections?view=timetable` — the day's ordered timetable, identity responses mocked. */
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { SectionTimetableService, bellFor, coverNeededFor, teacherLoadOf } from './section-timetable.service';
import { SectionsController } from './sections.controller';
import { parseLeaveCoverRows, parseShiftDay, type ShiftDay } from '../common/services/identity-client.service';

const SCHOOL = '00000000-0000-4000-8000-000000000001';
const P1 = 'period-1';
const P2 = 'period-2';
const P3 = 'period-3';
const TUE = '2026-12-08';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const base = { entityType: 'SECTION', isActive: true, schoolId: SCHOOL, courseId: 'c', academicYearId: 'y' };

const math = {
  ...base, sectionId: 'A', sectionName: 'Math 7A', courseName: 'Math', locationRoomNumber: '101', primaryTeacherId: 'me', primaryTeacherName: 'Me Teacher',
  staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }],
  meetings: [{ dayOfWeek: 2, classPeriodId: P2 }, { dayOfWeek: 3, classPeriodId: P1 }],
};
const science = {
  ...base, sectionId: 'B', sectionNumber: '7B', courseName: 'Science', roomNumber: 'Lab', primaryTeacherId: 'x', classPeriodId: P1, periodName: 'First',
  staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }, { staffId: 'me', classroomPosition: 'AssistantTeacher' }],
};
const english = {
  ...base, sectionId: 'C', sectionName: 'English 8A', courseName: 'English', primaryTeacherId: 'x',
  staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }], meetings: [{ dayOfWeek: 2, classPeriodId: P3 }],
};
const other = { ...base, sectionId: 'D', sectionName: 'Art', staff: [{ staffId: 'y', classroomPosition: 'TeacherOfRecord' }], meetings: [{ dayOfWeek: 2, classPeriodId: P1 }] };

const regularBell = {
  isInstructionalDay: true,
  bell: {
    bellScheduleId: 'bell-regular', name: 'Regular', dayType: 'regular', source: 'effective_default',
    periods: [
      { classPeriodId: P1, name: 'First', startTime: '10:00', endTime: '10:45', periodType: 'class', isAcademic: true, order: 1 },
      { classPeriodId: null, name: 'Break', startTime: '10:45', endTime: '11:00', periodType: 'break', isAcademic: false, order: 2 },
      { classPeriodId: P2, name: 'Second', startTime: '11:00', endTime: '11:45', periodType: 'class', isAcademic: true, order: 3 },
      { classPeriodId: P3, name: 'Third', startTime: '11:45', endTime: '12:30', periodType: 'class', isAcademic: true, order: 4 },
    ],
  },
};

function make(o: {
  sections?: any[];
  shift?: unknown | Error;
  leave?: unknown[] | Error;
  markers?: any[] | Error;
  scope?: any;
  ownStaffId?: string;
  enrollments?: any[];
  courses?: any[];
} = {}) {
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c, _t, key: string) => (o.sections ?? []).find((s) => key.endsWith(`#${s.sectionId}`)) ?? null),
    queryGSI: jest.fn(async (_c, index: string) => ({ items: index === 'GSI2' ? o.enrollments ?? [] : o.sections ?? [], hasMore: false })),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => {
      if (keys[0]?.entityKey.startsWith('COURSE#')) return o.courses ?? [];
      if (o.markers instanceof Error) throw o.markers;
      return o.markers ?? [];
    }),
  };
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: o.ownStaffId === undefined ? 'me' : o.ownStaffId || undefined, failed: false }),
    getShiftDay: jest.fn(async () => {
      if (o.shift instanceof Error) throw o.shift;
      return o.shift === null ? null : parseShiftDay(o.shift ?? regularBell);
    }),
    listApprovedLeave: jest.fn(async () => {
      if (o.leave instanceof Error) throw o.leave;
      return { rows: parseLeaveCoverRows(o.leave ?? []), truncated: false };
    }),
  };
  const scope = o.scope ?? { type: 'section', schoolId: SCHOOL, sectionIds: ['A', 'B'] };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (sc: any, id: string) => sc.type === 'school' || (sc.sectionIds ?? []).includes(id),
  };
  const rules = { schoolDays: jest.fn().mockResolvedValue([0, 1, 2, 3, 4, 5]) };
  const svc = new SectionTimetableService(dynamo as any, identity as any, dataScope as any, rules as any);
  return { svc, dynamo, identity, rules };
}

const q = (extra: Record<string, unknown>) => ({ schoolId: SCHOOL, view: 'timetable' as const, date: TUE, ...extra });
const brief = (periods: any[]) => periods.map((p) => [p.order, p.sectionId, p.classPeriodId, p.startTime, p.endTime]);

describe('timetable — the six #1627 scenarios', () => {
  it('a regular day: the teacher\'s periods in time order, with times, room, staff and attendance', async () => {
    const { svc, dynamo, identity } = make({
      sections: [math, science, english, other],
      markers: [{ sectionId: 'A', date: TUE }],
    });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out).toMatchObject({
      date: TUE, schoolId: SCHOOL, isSchoolDay: true,
      bell: { bellScheduleId: 'bell-regular', name: 'Regular', dayType: 'regular', source: 'effective_default' },
    });
    expect(out.coverUnavailable).toBeUndefined();
    expect(brief(out.periods)).toEqual([[1, 'B', P1, '10:00', '10:45'], [2, 'A', P2, '11:00', '11:45']]);
    expect(out.periods[0]).toMatchObject({
      periodName: 'First', sectionName: '7B Science', courseName: 'Science', room: 'Lab', cover: null, attendanceTaken: false,
      staff: [{ staffId: 'x', role: 'primary' }, { staffId: 'me', role: 'co' }],
    });
    expect(out.periods[1]).toMatchObject({
      periodName: 'Second', sectionName: 'Math 7A', room: '101', attendanceTaken: true,
      staff: [{ staffId: 'me', name: 'Me Teacher', role: 'primary' }],
    });
    // Request budget: one sections read, one shift profile, one leave read, one batch get.
    expect(dynamo.queryGSI).toHaveBeenCalledTimes(1);
    expect(identity.getShiftDay).toHaveBeenCalledTimes(1);
    expect(identity.listApprovedLeave).toHaveBeenCalledTimes(1);
    expect(identity.listApprovedLeave).toHaveBeenCalledWith(SCHOOL, { from: TUE, to: TUE, involving: 'me' }, ctx);
    expect(dynamo.batchGetItems).toHaveBeenCalledTimes(1);
    expect(dynamo.batchGetItems.mock.calls[0][1]).toEqual([
      { tenantId: 't', entityKey: `SEC_ATTEND_TAKEN#${TUE}#B` },
      { tenantId: 't', entityKey: `SEC_ATTEND_TAKEN#${TUE}#A` },
    ]);
  });

  it('an exam-day bell set on the date changes the times', async () => {
    const { svc } = make({
      sections: [math, science],
      shift: {
        isInstructionalDay: true,
        bell: {
          bellScheduleId: 'bell-exam', name: 'Exam day', dayType: 'testing', source: 'calendar_date',
          periods: [
            { classPeriodId: P1, name: 'Paper 1', startTime: '09:00', endTime: '10:30', order: 1 },
            { classPeriodId: P2, name: 'Paper 2', startTime: '11:00', endTime: '12:30', order: 2 },
          ],
        },
      },
    });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out.bell).toEqual({ bellScheduleId: 'bell-exam', name: 'Exam day', dayType: 'testing', source: 'calendar_date' });
    expect(brief(out.periods)).toEqual([[1, 'B', P1, '09:00', '10:30'], [2, 'A', P2, '11:00', '12:30']]);
    expect(out.periods.map((p) => p.periodName)).toEqual(['Paper 1', 'Paper 2']);
  });

  it('a half day drops the periods its bell leaves out', async () => {
    const { svc } = make({
      sections: [math, science],
      shift: {
        isInstructionalDay: true,
        bell: { bellScheduleId: 'bell-half', name: 'Half day', dayType: 'half_day', source: 'calendar_date', periods: [{ classPeriodId: P1, name: 'First', startTime: '10:00', endTime: '10:40', order: 1 }] },
      },
    });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(brief(out.periods)).toEqual([[1, 'B', P1, '10:00', '10:40']]);
  });

  it('a mid-year period edit: the old period before the change, the new one from it (meetingHistory)', async () => {
    const edited = {
      ...math, meetings: [{ dayOfWeek: 2, classPeriodId: P3 }], meetingsBeginDate: TUE,
      meetingHistory: [{ meetings: [{ dayOfWeek: 2, classPeriodId: P2 }], endDate: '2026-12-07' }],
    };
    const { svc } = make({ sections: [edited] });
    expect(brief((await svc.timetable(q({ teacher: 'me', date: '2026-12-01' }), ctx)).periods)).toEqual([[1, 'A', P2, '11:00', '11:45']]);
    expect(brief((await svc.timetable(q({ teacher: 'me' }), ctx)).periods)).toEqual([[1, 'A', P3, '11:45', '12:30']]);
  });

  it('a teacher replaced from a date keeps the classroom before it, not from it (staffHistory)', async () => {
    const replaced = {
      ...math, primaryTeacherId: 'z', primaryTeacherName: undefined,
      staff: [{ staffId: 'z', classroomPosition: 'TeacherOfRecord', beginDate: TUE }],
      staffHistory: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord', endDate: '2026-12-07' }],
    };
    const { svc } = make({ sections: [replaced] });
    expect((await svc.timetable(q({ teacher: 'me' }), ctx)).periods).toEqual([]);
    const before = await svc.timetable(q({ teacher: 'me', date: '2026-12-01' }), ctx);
    expect(before.periods.map((p) => [p.sectionId, p.staff])).toEqual([['A', [{ staffId: 'me', role: 'primary' }]]]);
  });

  it('a one-day cover: the substitute gets the period with cover, the absent teacher\'s period shows it, the next day has none', async () => {
    const leave = [{ leaveId: 'L1', staffId: 'x', staffName: 'Absent', substituteStaffId: 'me', substituteName: 'Me Teacher', startDate: TUE, endDate: TUE, status: 'approved' }];
    const sub = make({ sections: [math, english, other], leave });
    const mine = await sub.svc.timetable(q({ teacher: 'me' }), ctx);
    expect(brief(mine.periods)).toEqual([[1, 'A', P2, '11:00', '11:45'], [2, 'C', P3, '11:45', '12:30']]);
    expect(mine.periods[1].cover).toEqual({ substituteStaffId: 'me', substituteName: 'Me Teacher', leaveId: 'L1', absentStaffId: 'x' });
    expect(mine.periods[0].cover).toBeNull();

    const lead = make({ sections: [math, english, other], leave, scope: { type: 'school', schoolId: SCHOOL, role: 'Principal' } });
    const absent = await lead.svc.timetable(q({ staffId: 'x' }), ctx);
    expect(absent.periods.map((p) => [p.sectionId, p.cover?.substituteStaffId ?? null])).toEqual([['C', 'me']]);
    expect(lead.identity.listApprovedLeave).toHaveBeenCalledWith(SCHOOL, { from: TUE, to: TUE }, ctx);

    await lead.svc.timetable(q({ teacher: 'me' }), ctx);
    expect(lead.identity.listApprovedLeave).toHaveBeenLastCalledWith(SCHOOL, { from: TUE, to: TUE, involving: 'me' }, ctx);

    const wed = await make({ sections: [math, english], leave }).svc.timetable(q({ teacher: 'me', date: '2026-12-09' }), ctx);
    expect(wed.periods.map((p) => [p.sectionId, p.cover])).toEqual([['A', null]]);
  });
});

describe('timetable — unknowns are null, never invented', () => {
  it('the leave read fails: cover null everywhere, coverUnavailable, and no covered periods', async () => {
    const { svc } = make({ sections: [math, english], leave: new Error('403') });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out.coverUnavailable).toBe(true);
    expect(out.periods.map((p) => [p.sectionId, p.cover])).toEqual([['A', null]]);
  });

  it('the shift profile fails: bell, times and isSchoolDay are null; the school week places legacy periods', async () => {
    const { svc, rules } = make({ sections: [math, science], shift: new Error('503') });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out).toMatchObject({ isSchoolDay: null, bell: null });
    expect(rules.schoolDays).toHaveBeenCalledTimes(1);
    expect(out.periods.map((p) => [p.sectionId, p.startTime, p.endTime, p.periodName])).toEqual([
      ['B', null, null, 'First'],
      ['A', null, null, null],
    ]);
  });

  it('no calendar row for the date (404): times null, the school week decides the day', async () => {
    const tue = make({ sections: [math, science], shift: null });
    const out = await tue.svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out).toMatchObject({ isSchoolDay: true, bell: null });
    expect(out.periods.map((p) => [p.sectionId, p.startTime])).toEqual([['B', null], ['A', null]]);
    const sat = make({ sections: [math, science], shift: null });
    sat.rules.schoolDays.mockResolvedValue([0, 1, 2, 3, 4, 5]);
    expect(await sat.svc.timetable(q({ teacher: 'me', date: '2026-12-12' }), ctx)).toMatchObject({ isSchoolDay: false, periods: [] });
  });

  it('a truncated leave read is treated as unavailable', async () => {
    const { svc, identity } = make({ sections: [math] });
    identity.listApprovedLeave.mockResolvedValue({ rows: [], truncated: true });
    expect(await svc.timetable(q({ teacher: 'me' }), ctx)).toMatchObject({ coverUnavailable: true });
  });

  it('the attendance markers cannot be read: attendanceTaken is null', async () => {
    const { svc } = make({ sections: [math], markers: new Error('throttled') });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out.periods.map((p) => p.attendanceTaken)).toEqual([null]);
  });

  it('a non-school day has no periods and reads neither leave nor attendance', async () => {
    const { svc, identity, dynamo } = make({ sections: [math], shift: { isInstructionalDay: false, bell: null } });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out).toEqual({ date: TUE, schoolId: SCHOOL, isSchoolDay: false, bell: null, periods: [] });
    expect(identity.listApprovedLeave).not.toHaveBeenCalled();
    expect(dynamo.batchGetItems).not.toHaveBeenCalled();
  });
});

describe('timetable — who sees what', () => {
  const leader = { type: 'school', schoolId: SCHOOL, role: 'Principal' };

  it('a student\'s timetable uses their classroom memberships on the date', async () => {
    const { svc, dynamo } = make({
      sections: [math, science, english],
      scope: leader,
      enrollments: [
        { sectionId: 'A', schoolId: SCHOOL, tenantId: 't', isActive: true, enrolledAt: '2026-04-01T00:00:00Z' },
        { sectionId: 'C', schoolId: SCHOOL, tenantId: 't', isActive: false, enrolledAt: '2026-04-01T00:00:00Z', endDate: '2026-12-07' },
        { sectionId: 'B', schoolId: SCHOOL, tenantId: 't', isActive: true, enrolledAt: '2026-12-09T00:00:00Z' },
      ],
    });
    const out = await svc.timetable(q({ studentId: 'student-1' }), ctx);
    expect(out.periods.map((p) => p.sectionId)).toEqual(['A']);
    expect(dynamo.queryGSI.mock.calls.find((c) => c[1] === 'GSI2')?.slice(2, 4)).toEqual(['student-1', 'SEC_ENROLL#']);
  });

  it('one classroom by id, within the caller\'s scope', async () => {
    const { svc } = make({ sections: [math, english] });
    expect((await svc.timetable(q({ sectionId: 'A' }), ctx)).periods.map((p) => p.sectionId)).toEqual(['A']);
    await expect(svc.timetable(q({ sectionId: 'C' }), ctx)).rejects.toThrow(NotFoundException);
  });

  it('a teacher may read their own staff id, not another\'s nor a student\'s', async () => {
    const { svc } = make({ sections: [math] });
    expect((await svc.timetable(q({ staffId: 'me' }), ctx)).periods).toHaveLength(1);
    await expect(svc.timetable(q({ staffId: 'x' }), ctx)).rejects.toThrow(ForbiddenException);
    await expect(svc.timetable(q({ studentId: 'student-1' }), ctx)).rejects.toThrow(ForbiddenException);
  });

  it('a student or parent scope is refused (the portal is out of scope)', async () => {
    const { svc } = make({ scope: { type: 'student', schoolId: SCHOOL, studentIds: ['s1'] } });
    await expect(svc.timetable(q({ teacher: 'me' }), ctx)).rejects.toThrow(ForbiddenException);
  });

  it('a caller with no staff record gets no periods', async () => {
    const { svc, dynamo } = make({ sections: [math], ownStaffId: '' });
    const out = await svc.timetable(q({ teacher: 'me' }), ctx);
    expect(out.periods).toEqual([]);
    expect(dynamo.queryGSI).not.toHaveBeenCalled();
  });
});

describe('timetable query on GET /academics/sections', () => {
  const tenant = { userId: 'u', tenantId: 't' } as any;
  const req = { headers: {} } as any;
  type Extra = Partial<Record<'teacher' | 'staffId' | 'studentId' | 'sectionId' | 'date' | 'scope' | 'limit' | 'cursor' | 'cover', string>>;
  const call = (controller: SectionsController, view: string, extra: Extra = {}, res?: any) =>
    controller.listSections(SCHOOL, extra.limit ?? '', extra.cursor ?? '', '', '', '', undefined as never, tenant, req, undefined, undefined, extra.teacher, extra.date, view, extra.staffId, extra.studentId, extra.sectionId, extra.scope, res, undefined, undefined, extra.cover);

  it('needs exactly one subject and a valid date, and is never cached', async () => {
    const timetable = { timetable: jest.fn().mockResolvedValue({ periods: [] }) };
    const controller = new SectionsController({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, timetable as never, {} as never, {} as never, {} as never);
    await expect(call(controller, 'timetable')).rejects.toThrow(BadRequestException);
    await expect(call(controller, 'timetable', { teacher: 'me', staffId: '00000000-0000-4000-8000-000000000002' })).rejects.toThrow(BadRequestException);
    await expect(call(controller, 'timetable', { teacher: 'me', date: '08-12-2026' })).rejects.toThrow(BadRequestException);
    await expect(call(controller, 'grid', { teacher: 'me' })).rejects.toThrow(BadRequestException);
    const res = { setHeader: jest.fn() };
    await call(controller, 'timetable', { teacher: 'me', date: TUE }, res);
    expect(timetable.timetable).toHaveBeenCalledWith(expect.objectContaining({ schoolId: SCHOOL, teacher: 'me', date: TUE }), expect.anything());
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  it('scope=school stands alone, and limit and cursor pass through only with it', async () => {
    const timetable = { timetable: jest.fn().mockResolvedValue({ periods: [] }) };
    const controller = new SectionsController({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, timetable as never, {} as never, {} as never, {} as never);
    await expect(call(controller, 'timetable', { scope: 'school', teacher: 'me' })).rejects.toThrow(BadRequestException);
    await expect(call(controller, 'timetable', { scope: 'all' })).rejects.toThrow(BadRequestException);
    await expect(call(controller, 'timetable', { scope: 'school', limit: '0' })).rejects.toThrow(BadRequestException);
    await call(controller, 'timetable', { scope: 'school', limit: '50', cursor: 'abc' });
    expect(timetable.timetable).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'school', limit: 50, cursor: 'abc' }), expect.anything());
    await call(controller, 'timetable', { teacher: 'me', limit: '50' });
    expect(timetable.timetable.mock.calls.at(-1)?.[0]).not.toHaveProperty('limit');
    await call(controller, 'timetable', { scope: 'school', cover: 'needed' });
    expect(timetable.timetable).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'school', cover: 'needed' }), expect.anything());
    await expect(call(controller, 'timetable', { scope: 'school', cover: 'all' })).rejects.toThrow(BadRequestException);
    await expect(call(controller, 'timetable', { teacher: 'me', cover: 'needed' })).rejects.toThrow(BadRequestException);
  });
});

describe('timetable — the whole school (scope=school)', () => {
  const leader = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
  const leave = [{ leaveId: 'L1', staffId: 'x', substituteStaffId: 'me', substituteName: 'Me Teacher', startDate: TUE, endDate: TUE, status: 'approved' }];

  it('every classroom\'s periods in time order, with each teacher\'s load, in the same request budget', async () => {
    const { svc, dynamo, identity } = make({ sections: [math, science, english, other], scope: leader, leave });
    const out = await svc.timetable(q({ scope: 'school' }), ctx);
    expect(brief(out.periods)).toEqual([
      [1, 'B', P1, '10:00', '10:45'],
      [2, 'D', P1, '10:00', '10:45'],
      [3, 'A', P2, '11:00', '11:45'],
      [4, 'C', P3, '11:45', '12:30'],
    ]);
    expect(out.teacherLoad).toEqual([
      { staffId: 'me', name: 'Me Teacher', periods: 1, covering: 2 },
      { staffId: 'y', periods: 1, covering: 0 },
    ]);
    expect(out.nextCursor).toBeUndefined();
    expect(identity.listApprovedLeave).toHaveBeenCalledWith(SCHOOL, { from: TUE, to: TUE }, ctx);
    expect(identity.getOwnStaffId).not.toHaveBeenCalled();
    expect(dynamo.queryGSI).toHaveBeenCalledTimes(1);
    expect(dynamo.getItem).not.toHaveBeenCalled();
    expect(dynamo.batchGetItems).toHaveBeenCalledTimes(1);
  });

  it('pages by limit and cursor; the load covers the whole day on every page', async () => {
    const { svc, dynamo } = make({ sections: [math, science, english, other], scope: leader });
    const first = await svc.timetable(q({ scope: 'school', limit: 3 }), ctx);
    expect(first.periods.map((p) => p.order)).toEqual([1, 2, 3]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await svc.timetable(q({ scope: 'school', limit: 3, cursor: first.nextCursor }), ctx);
    expect(second.periods.map((p) => [p.order, p.sectionId])).toEqual([[4, 'C']]);
    expect(second.nextCursor).toBeUndefined();
    expect(second.teacherLoad).toEqual(first.teacherLoad);
    expect(dynamo.batchGetItems.mock.calls[1][1]).toEqual([{ tenantId: 't', entityKey: `SEC_ATTEND_TAKEN#${TUE}#C` }]);
    await expect(svc.timetable(q({ scope: 'school', cursor: 'not-a-cursor' }), ctx)).rejects.toThrow(BadRequestException);
  });

  it('needs a school-wide role', async () => {
    const { svc, dynamo } = make({ sections: [math] });
    await expect(svc.timetable(q({ scope: 'school' }), ctx)).rejects.toThrow(ForbiddenException);
    expect(dynamo.queryGSI).not.toHaveBeenCalled();
  });

  it('a non-school day is empty with no load', async () => {
    const { svc } = make({ sections: [math], scope: leader, shift: { isInstructionalDay: false } });
    const out = await svc.timetable(q({ scope: 'school' }), ctx);
    expect(out.periods).toEqual([]);
  });

  it('teacherLoadOf counts a co-teacher who covers the absent primary once, as covering', () => {
    const period = {
      staff: [{ staffId: 'x', role: 'primary' }, { staffId: 'me', role: 'co' }],
      cover: { substituteStaffId: 'me', absentStaffId: 'x' },
    } as any;
    expect(teacherLoadOf([period])).toEqual([{ staffId: 'me', periods: 0, covering: 1 }]);
  });

  it('teacherLoadOf ignores non-teaching staff', () => {
    expect(teacherLoadOf([{ staff: [{ staffId: 'a', role: 'staff' }, { staffId: 'b', role: 'co' }], cover: null } as any])).toEqual([
      { staffId: 'b', periods: 1, covering: 0 },
    ]);
  });
});

describe('periods needing cover (scope=school&cover=needed)', () => {
  const leader = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
  const away = (staffId: string, extra: Record<string, unknown> = {}) => ({ leaveId: `L-${staffId}`, staffId, staffName: `Name ${staffId}`, startDate: TUE, endDate: TUE, status: 'approved', ...extra });

  it('lists only periods whose teachers are all on leave with no substitute', async () => {
    const { svc } = make({ sections: [math, science, english, other], scope: leader, leave: [away('x'), away('y')] });
    const out = await svc.timetable(q({ scope: 'school', cover: 'needed' }), ctx);
    expect(out.periods.map((p) => [p.sectionId, p.coverNeeded])).toEqual([
      ['D', { absentStaffId: 'y', absentName: 'Name y', leaveId: 'L-y' }],
      ['C', { absentStaffId: 'x', absentName: 'Name x', leaveId: 'L-x' }],
    ]);
    expect(out.periods.map((p) => p.order)).toEqual([2, 4]);
  });

  it('the load still counts the whole day', async () => {
    const { svc } = make({ sections: [math, science, english, other], scope: leader, leave: [away('x')] });
    const all = await svc.timetable(q({ scope: 'school' }), ctx);
    const needed = await svc.timetable(q({ scope: 'school', cover: 'needed' }), ctx);
    expect(needed.teacherLoad).toEqual(all.teacherLoad);
    expect(all.periods.find((p) => p.sectionId === 'C')?.coverNeeded).toEqual({ absentStaffId: 'x', absentName: 'Name x', leaveId: 'L-x' });
    expect(all.periods.find((p) => p.sectionId === 'A')?.coverNeeded).toBeNull();
  });

  it('a named substitute means no cover is needed', async () => {
    const { svc } = make({ sections: [english], scope: leader, leave: [away('x', { substituteStaffId: 'me', substituteName: 'Me Teacher' })] });
    const out = await svc.timetable(q({ scope: 'school', cover: 'needed' }), ctx);
    expect(out.periods).toEqual([]);
  });

  it('a failed leave read gives no cover-needed periods rather than an error', async () => {
    const { svc } = make({ sections: [english], scope: leader, leave: new Error('identity down') });
    const out = await svc.timetable(q({ scope: 'school', cover: 'needed' }), ctx);
    expect(out.periods).toEqual([]);
  });

  it('coverNeededFor: a co-teacher still present means the class is covered', () => {
    const rows = parseLeaveCoverRows([away('x')]);
    expect(coverNeededFor(science as any, TUE, rows)).toBeNull();
    expect(coverNeededFor(science as any, TUE, parseLeaveCoverRows([away('x'), away('me')]))).toEqual({ absentStaffId: 'x', absentName: 'Name x', leaveId: 'L-x' });
  });

  it('coverNeededFor: leave on another day, or a class with no teacher, needs nothing', () => {
    expect(coverNeededFor(english as any, TUE, parseLeaveCoverRows([away('x', { startDate: '2026-12-09', endDate: '2026-12-10' })]))).toBeNull();
    expect(coverNeededFor({ ...english, staff: [], primaryTeacherId: undefined } as any, TUE, parseLeaveCoverRows([away('x')]))).toBeNull();
  });
});

describe('identity contract parsing (tolerant)', () => {
  it('reads the shift-profile bell and drops what it cannot read', () => {
    const day: ShiftDay = parseShiftDay({
      isInstructionalDay: true,
      bell: { bellScheduleId: 'b', source: 'calendar_date', periods: [{ classPeriodId: P1, startTime: '9:05', endTime: 'late', order: 'x' }, null] },
    });
    expect(day).toEqual({
      isInstructionalDay: true,
      classification: null,
      bell: { bellScheduleId: 'b', name: null, dayType: null, source: 'calendar_date', periods: [{ classPeriodId: P1, name: null, startTime: '09:05', endTime: null, order: null }] },
      gradeBells: [],
    });
    expect(parseShiftDay({ classification: 'regular', bell: { source: 'other' } })).toEqual({ isInstructionalDay: null, classification: 'regular', bell: null, gradeBells: [] });
    expect(parseShiftDay({ classification: 7 })).toMatchObject({ classification: null });
    expect(parseShiftDay(undefined)).toEqual({ isInstructionalDay: null, classification: null, bell: null, gradeBells: [] });
  });

  it('reads approved leave rows with their substitute, skipping incomplete or unapproved ones', () => {
    expect(parseLeaveCoverRows([
      { leaveId: 'L1', staffId: 'x', startDate: '2026-12-08T00:00:00Z', endDate: '2026-12-08', substituteStaffId: 'me', substituteStaffName: 'Me' },
      { staffId: 'y', startDate: '2026-12-08', endDate: '2026-12-08', status: 'pending' },
      { startDate: '2026-12-08', endDate: '2026-12-08' },
    ])).toEqual([{ leaveId: 'L1', staffId: 'x', startDate: TUE, endDate: TUE, substituteStaffId: 'me', substituteName: 'Me' }]);
    expect(parseLeaveCoverRows(undefined)).toEqual([]);
  });
});

describe('timetable — grade bells (#1638 B3/B5)', () => {
  const leader = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
  const nursery = { ...base, sectionId: 'N', sectionName: 'Nursery A', courseId: 'c-nur', staff: [{ staffId: 'y', classroomPosition: 'TeacherOfRecord' }], meetings: [{ dayOfWeek: 2, classPeriodId: P1 }] };
  const seven = { ...other, courseId: 'c-7' };
  const morningBell = {
    bellScheduleId: 'bell-morning', name: 'Morning', dayType: 'regular', source: 'effective_default',
    periods: [{ classPeriodId: P1, name: 'First', startTime: '06:00', endTime: '06:40', order: 1 }],
  };
  const shift = { ...regularBell, gradeBells: [{ gradeLevels: ['PG', 'NUR'], bell: morningBell }] };
  const courses = [{ courseId: 'c-nur', gradeLevels: ['Nursery', 'NUR'] }, { courseId: 'c-7', gradeLevels: ['7'] }];

  it("each classroom takes its course grade's bell, else the school-wide one", async () => {
    const { svc, dynamo } = make({ sections: [nursery, seven], scope: leader, shift, courses });
    const out = await svc.timetable(q({ scope: 'school' }), ctx);
    expect(brief(out.periods)).toEqual([[1, 'N', P1, '06:00', '06:40'], [2, 'D', P1, '10:00', '10:45']]);
    expect(out.bell?.bellScheduleId).toBe('bell-regular');
    const courseReads = dynamo.batchGetItems.mock.calls.filter((c) => c[1][0]?.entityKey.startsWith('COURSE#'));
    expect(courseReads).toHaveLength(1);
    expect(courseReads[0][1].map((k: { entityKey: string }) => k.entityKey).sort()).toEqual([`COURSE#${SCHOOL}#c-7`, `COURSE#${SCHOOL}#c-nur`]);
  });

  it('no grade bells that day: courses are not read', async () => {
    const { svc, dynamo } = make({ sections: [nursery, seven], scope: leader, courses });
    await svc.timetable(q({ scope: 'school' }), ctx);
    expect(dynamo.batchGetItems.mock.calls.some((c) => c[1][0]?.entityKey.startsWith('COURSE#'))).toBe(false);
  });

  it('bellFor: the first course grade with a grade bell, alias-aware; else the school-wide bell', () => {
    const day = parseShiftDay(shift);
    expect(bellFor(day, ['3', 'Class 1'])?.bellScheduleId).toBe('bell-regular');
    expect(bellFor(day, ['nur'])?.bellScheduleId).toBe('bell-morning');
    expect(bellFor(null, ['NUR'])).toBeNull();
  });

  it('parses gradeBells tolerantly', () => {
    expect(parseShiftDay({ ...regularBell, gradeBells: [{ gradeLevels: ['1'], bell: { source: 'nope' } }, { gradeLevels: [], bell: morningBell }, 'x'] }).gradeBells).toEqual([]);
    expect(parseShiftDay(regularBell).gradeBells).toEqual([]);
  });
});
