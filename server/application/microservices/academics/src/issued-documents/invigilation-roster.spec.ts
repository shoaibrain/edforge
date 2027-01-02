/**
 * #1782 — exam invigilation rosters: the query, who may print, the sittings,
 * how duties are spread, staff and room checks, the audit row, and the PDF.
 */
import 'reflect-metadata';
import { invigilationRosterQuerySchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { InvigilationRosterService, assignInvigilators, sittingsOf, type Invigilator } from './invigilation-roster.service';
import { InvigilationRosterController } from './id-cards.controller';
import { IssuedDocumentsService } from './issued-documents.service';
import { StaffIdCardsService } from './staff-id-cards.service';
import { buildExamTimetable } from '../exams/exam-timetable';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const EXAM = 'dddddddd-0000-4000-8000-000000000001';
const R1 = 'eeeeeeee-0000-4000-8000-000000000001';
const R2 = 'eeeeeeee-0000-4000-8000-000000000002';
const T = (n: number) => `ffffffff-0000-4000-8000-00000000000${n}`;
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const EXAM_ROW = { examId: EXAM, schoolId: SCHOOL, academicYearId: 'ay-1', examName: 'Third Term Exam', status: 'scheduled', startDate: '2026-12-20', endDate: '2026-12-30', gradeLevels: ['5', '6'] };
const TIMETABLE = buildExamTimetable(EXAM_ROW, [
  { examCourseId: 'p1', courseId: 'c1', courseName: 'English', sittingDate: '2026-12-20', startTime: '10:00', endTime: '13:00', gradeLevels: ['5'] },
  { examCourseId: 'p2', courseId: 'c2', courseName: 'Maths', sittingDate: '2026-12-20', startTime: '10:00', endTime: '13:00', gradeLevels: ['6'] },
  { examCourseId: 'p3', courseId: 'c3', courseName: 'Art', sittingDate: '2026-12-20', startTime: '14:00', endTime: '15:00', gradeLevels: ['6'] },
  { examCourseId: 'p4', courseId: 'c4', courseName: 'Science', sittingDate: '2026-12-22', gradeLevels: ['5', '6'] },
  { examCourseId: 'p5', courseId: 'c5', courseName: 'Computer', gradeLevels: ['5'] },
]);
const people = (n: number): Invigilator[] => Array.from({ length: n }, (_, i) => ({ staffId: `s${i}`, name: `T${i}` }));

describe('query and route', () => {
  it('needs the school and rooms; staff, perRoom and the window are optional', () => {
    expect(invigilationRosterQuerySchema.parse({ schoolId: SCHOOL, rooms: R1 })).toMatchObject({ rooms: [R1], perRoom: 1 });
    expect(invigilationRosterQuerySchema.parse({ schoolId: SCHOOL, rooms: R1, staff: `${T(1)},${T(2)}`, perRoom: '2' })).toMatchObject({ staff: [T(1), T(2)], perRoom: 2 });
    expect(invigilationRosterQuerySchema.safeParse({ schoolId: SCHOOL }).success).toBe(false);
    expect(invigilationRosterQuerySchema.safeParse({ schoolId: SCHOOL, rooms: R1, perRoom: '6' }).success).toBe(false);
    expect(invigilationRosterQuerySchema.safeParse({ schoolId: SCHOOL, rooms: R1, from: '2026-12-22', to: '2026-12-20' }).success).toBe(false);
  });

  it('the route asks for students:view', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, InvigilationRosterController.prototype.getInvigilationRoster)).toEqual({ resource: 'students', action: 'view' });
  });
});

describe('sittingsOf', () => {
  it('one sitting per date and paper time, undated papers left out, within the window', () => {
    expect(sittingsOf(TIMETABLE)).toEqual([
      { date: '2026-12-20', startTime: '10:00', endTime: '13:00' },
      { date: '2026-12-20', startTime: '14:00', endTime: '15:00' },
      { date: '2026-12-22' },
    ]);
    expect(sittingsOf(TIMETABLE, '2026-12-21')).toEqual([{ date: '2026-12-22' }]);
    expect(sittingsOf(TIMETABLE, undefined, '2026-12-19')).toEqual([]);
  });

  it('papers whose times overlap on one day become one sitting spanning them', () => {
    const paper = (id: string, startTime?: string, endTime?: string) =>
      ({ examCourseId: id, courseId: id, courseName: id, sittingDate: '2026-12-20', startTime, endTime, gradeLevels: ['5'] });
    const t = buildExamTimetable(EXAM_ROW, [
      paper('a', '10:00', '12:00'), paper('b', '10:00', '13:00'), paper('c', '12:30', '14:00'),
      paper('d', '14:00', '15:00'), paper('e', '16:00'), paper('f', '16:00', '17:00'), paper('g'),
    ]);
    expect(sittingsOf(t)).toEqual([
      { date: '2026-12-20', startTime: '10:00', endTime: '14:00' },
      { date: '2026-12-20', startTime: '14:00', endTime: '15:00' },
      { date: '2026-12-20', startTime: '16:00', endTime: '17:00' },
    ]);
  });
});

describe('assignInvigilators', () => {
  it('spreads duties evenly, never twice in one sitting, and moves people between rooms', () => {
    const sittings = [{ date: '2026-12-20' }, { date: '2026-12-21' }, { date: '2026-12-22' }];
    const { duties, load } = assignInvigilators(sittings, ['A', 'B'], people(3), 1);
    expect(duties.map((d) => `${d.date} ${d.room} ${d.invigilators.join('+')}`)).toEqual([
      '2026-12-20 A T0', '2026-12-20 B T1',
      '2026-12-21 A T2', '2026-12-21 B T0',
      '2026-12-22 A T1', '2026-12-22 B T2',
    ]);
    expect([...load.values()]).toEqual([2, 2, 2]);
    for (const s of sittings) {
      const names = duties.filter((d) => d.date === s.date).flatMap((d) => d.invigilators);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it('skips anyone away that day and refuses a sitting that cannot be staffed', () => {
    const sittings = [{ date: '2026-12-20' }, { date: '2026-12-21' }];
    const away = (id: string, date: string) => id === 's0' && date === '2026-12-20';
    const { duties, load } = assignInvigilators(sittings, ['A'], people(2), 1, away);
    expect(duties.map((d) => `${d.date} ${d.invigilators.join('+')}`)).toEqual(['2026-12-20 T1', '2026-12-21 T0']);
    expect([...load.values()]).toEqual([1, 1]);
    expect(() => assignInvigilators(sittings, ['A', 'B'], people(2), 1, away)).toThrow(expect.objectContaining({
      response: expect.objectContaining({ code: 'NOT_ENOUGH_INVIGILATORS', meta: { needed: 2, staff: 2, available: 1, date: '2026-12-20' } }),
    }));
  });

  it('puts perRoom people in each room and refuses when there are too few staff', () => {
    expect(assignInvigilators([{ date: '2026-12-20' }], ['A', 'B'], people(4), 2).duties.map((d) => d.invigilators)).toEqual([['T0', 'T1'], ['T2', 'T3']]);
    expect(() => assignInvigilators([{ date: '2026-12-20' }], ['A', 'B'], people(3), 2)).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'NOT_ENOUGH_INVIGILATORS' }) }));
  });
});

describe('InvigilationRosterService', () => {
  const STAFF = [1, 2, 3].map((n) => ({ staffId: T(n), firstName: `Teacher`, lastSurname: `${n}`, email: '', role: 'teacher', employmentStatus: 'active' }));
  function build(opts: { role?: string; scopeType?: string; exam?: any; rooms?: Record<string, any>; leave?: any[]; truncated?: boolean } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async () => (opts.exam === undefined ? EXAM_ROW : opts.exam)),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: opts.scopeType ?? 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }) };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const rooms = opts.rooms ?? {
      [R1]: { locationId: R1, schoolId: SCHOOL, roomNumber: '101', buildingName: 'Main', locationType: 'classroom' },
      [R2]: { locationId: R2, schoolId: SCHOOL, roomNumber: '102', locationType: 'classroom' },
    };
    const identity: any = {
      getLocation: jest.fn(async (_s: string, id: string) => rooms[id] ?? null),
      getSchoolStaff: jest.fn().mockResolvedValue({ items: STAFF, hasMore: false }),
      listApprovedLeave: jest.fn().mockResolvedValue({ rows: opts.leave ?? [], truncated: !!opts.truncated }),
      getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School' }, urls: {} }),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('none')),
      getSchool: jest.fn().mockResolvedValue({ name: 'Sample School' }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      getAcademicYears: jest.fn().mockResolvedValue([]),
    };
    const issued = new IssuedDocumentsService(ddb, scope, {} as any, audit, identity, { docVerifyOn: async () => false, setStatus: async () => undefined } as any, {} as any, {} as never);
    const staffList = new StaffIdCardsService(ddb, scope, audit, identity, issued, {} as never);
    const exams: any = { timetable: jest.fn().mockResolvedValue(TIMETABLE) };
    return { svc: new InvigilationRosterService(ddb, scope, audit, identity, issued, exams, staffList), audit, identity };
  }
  const q = (over: Record<string, unknown> = {}) => invigilationRosterQuerySchema.parse({ schoolId: SCHOOL, rooms: `${R1},${R2}`, ...over });

  it('is refused while the flag is off, outside the school administration, and without whole-school access', async () => {
    expect(await code(build().svc.render(EXAM, q(), ctx))).toBe('INVIGILATION_ROSTER_DISABLED');
    flags({ acadInvigilationRoster: 'enforce' });
    expect(await code(build({ role: 'Teacher' }).svc.render(EXAM, q(), ctx))).toBe('INVIGILATION_ROSTER_FORBIDDEN');
    expect(await code(build({ scopeType: 'sections' }).svc.render(EXAM, q(), ctx))).toBe('SCHOOL_SCOPE_REQUIRED');
    expect(await code(build({ exam: null }).svc.render(EXAM, q(), ctx))).toBe('EXAM_NOT_FOUND');
    expect(await code(build({ exam: { ...EXAM_ROW, status: 'draft' } }).svc.render(EXAM, q(), ctx))).toBe('EXAM_NOT_SCHEDULED');
  });

  it('needs sittings in the window, known rooms, staff at the school and enough of them', async () => {
    flags({ acadInvigilationRoster: 'enforce' });
    expect(await code(build().svc.render(EXAM, q({ from: '2026-12-25' }), ctx))).toBe('NO_SITTINGS');
    expect(await code(build({ rooms: {} }).svc.render(EXAM, q(), ctx))).toBe('ROOM_NOT_FOUND');
    expect(await code(build({ rooms: { [R1]: { locationId: R1, schoolId: 'other', roomNumber: '9' } } }).svc.render(EXAM, q({ rooms: R1 }), ctx))).toBe('ROOM_NOT_FOUND');
    expect(await code(build().svc.render(EXAM, q({ staff: `${T(1)},${T(9)}` }), ctx))).toBe('STAFF_NOT_AT_SCHOOL');
    expect(await code(build().svc.render(EXAM, q({ perRoom: '2' }), ctx))).toBe('NOT_ENOUGH_INVIGILATORS');
  }, 30_000);

  it('lists active teachers by default, audits the print, and returns the PDF', async () => {
    flags({ acadInvigilationRoster: 'enforce' });
    const { svc, audit, identity } = build();
    const out = await svc.render(EXAM, q(), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(out.fileName).toBe('Third-Term-Exam_invigilation.pdf');
    expect(identity.getSchoolStaff).toHaveBeenCalledWith(SCHOOL, ctx, expect.objectContaining({ role: 'teacher', employmentStatus: 'active' }));
    expect(audit.commit).toHaveBeenCalledWith(expect.anything(), ctx, [], [expect.objectContaining({
      action: 'EXAM_INVIGILATION_ROSTER_PRINTED', target: { type: 'exam', id: EXAM },
      after: { roomIds: [R1, R2], staffIds: [T(1), T(2), T(3)], perRoom: 1, sittings: 3, staffOnLeave: 0 },
    })]);
  }, 30_000);

  it('reads approved leave over the sittings and leaves people on leave off those days', async () => {
    flags({ acadInvigilationRoster: 'enforce' });
    const leave = [
      { staffId: T(1), startDate: '2026-12-19', endDate: '2026-12-20' },
      { staffId: 'someone-else', startDate: '2026-12-20', endDate: '2026-12-22' },
    ];
    const { svc, identity, audit } = build({ leave });
    await svc.render(EXAM, q(), ctx);
    expect(identity.listApprovedLeave).toHaveBeenCalledWith(SCHOOL, { from: '2026-12-20', to: '2026-12-22' }, ctx);
    expect(audit.commit.mock.calls[0][3][0].after.staffOnLeave).toBe(1);
    expect(await code(build({ leave, rooms: undefined }).svc.render(EXAM, q({ perRoom: '1', staff: `${T(1)},${T(2)}` }), ctx))).toBe('NOT_ENOUGH_INVIGILATORS');
    expect(await code(build({ truncated: true }).svc.render(EXAM, q(), ctx))).toBe('LEAVE_LIST_TOO_LONG');
  }, 30_000);
});
