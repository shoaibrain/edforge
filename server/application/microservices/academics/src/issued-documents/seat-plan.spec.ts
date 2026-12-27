/**
 * #1782 — exam seat plans: the query, who may print, which students sit,
 * how seats are spread across rooms, the audit row, and the PDF.
 */
import 'reflect-metadata';
import { seatPlanQuerySchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { SeatPlanService, allocateSeats, type SeatCandidate } from './seat-plan.service';
import { SeatPlanController } from './id-cards.controller';
import { IssuedDocumentsService } from './issued-documents.service';
import { buildExamTimetable } from '../exams/exam-timetable';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const EXAM = 'dddddddd-0000-4000-8000-000000000001';
const R1 = 'eeeeeeee-0000-4000-8000-000000000001';
const R2 = 'eeeeeeee-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const EXAM_ROW = { examId: EXAM, schoolId: SCHOOL, academicYearId: 'ay-1', examName: 'Third Term Exam', status: 'scheduled', startDate: '2026-12-20', endDate: '2026-12-30', gradeLevels: ['5', '6', '7'] };
const TIMETABLE = buildExamTimetable(EXAM_ROW, [
  { examCourseId: 'p1', courseId: 'c1', courseName: 'English', sittingDate: '2026-12-20', gradeLevels: ['5', '6'] },
  { examCourseId: 'p2', courseId: 'c2', courseName: 'Science', sittingDate: '2026-12-21', gradeLevels: ['7'] },
]);
const cand = (grade: string, n: number): SeatCandidate[] =>
  Array.from({ length: n }, (_, i) => ({ studentId: `${grade}-${i}`, name: `G${grade} ${i}`, studentNumber: `${grade}-${String(i + 1).padStart(2, '0')}`, gradeLevel: grade }));

describe('query and route', () => {
  it('needs the school and 1 to 50 rooms; date and seats per room are optional', () => {
    expect(seatPlanQuerySchema.parse({ schoolId: SCHOOL, rooms: `${R1}, ${R2}`, seatsPerRoom: '30' })).toMatchObject({ rooms: [R1, R2], seatsPerRoom: 30 });
    expect(seatPlanQuerySchema.safeParse({ schoolId: SCHOOL }).success).toBe(false);
    expect(seatPlanQuerySchema.safeParse({ schoolId: SCHOOL, rooms: 'room-1' }).success).toBe(false);
    expect(seatPlanQuerySchema.safeParse({ schoolId: SCHOOL, rooms: Array.from({ length: 51 }, () => R1).join(',') }).success).toBe(false);
    expect(seatPlanQuerySchema.safeParse({ schoolId: SCHOOL, rooms: R1, date: '20-12-2026' }).success).toBe(false);
  });

  it('the route asks for students:view', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, SeatPlanController.prototype.getSeatPlan)).toEqual({ resource: 'students', action: 'view' });
  });
});

describe('allocateSeats', () => {
  it('alternates grades seat by seat, in student-number order, and fills rooms in the order given', () => {
    const plan = allocateSeats([...cand('6', 2), ...cand('5', 3)], [{ room: 'A', seats: 3 }, { room: 'B', seats: 10 }]);
    expect(plan.map((r) => r.room)).toEqual(['A', 'B']);
    expect(plan[0].seats).toEqual([
      { seat: 1, name: 'G5 0', studentNumber: '5-01', className: '5' },
      { seat: 2, name: 'G6 0', studentNumber: '6-01', className: '6' },
      { seat: 3, name: 'G5 1', studentNumber: '5-02', className: '5' },
    ]);
    expect(plan[1].seats.map((s) => s.name)).toEqual(['G6 1', 'G5 2']);
  });

  it('leaves out rooms nobody needs and refuses when the students do not fit', () => {
    expect(allocateSeats(cand('5', 2), [{ room: 'A', seats: 5 }, { room: 'B', seats: 5 }]).map((r) => r.room)).toEqual(['A']);
    expect(() => allocateSeats(cand('5', 11), [{ room: 'A', seats: 5 }, { room: 'B', seats: 5 }])).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'NOT_ENOUGH_SEATS' }) }));
  });
});

describe('SeatPlanService', () => {
  const ENROLLMENTS = [
    { entityType: 'ENROLLMENT', studentId: 's1', schoolId: SCHOOL, gradeLevel: '5', status: 'enrolled', studentName: 'Asha' },
    { entityType: 'ENROLLMENT', studentId: 's2', schoolId: SCHOOL, gradeLevel: '6', status: 'active' },
    { entityType: 'ENROLLMENT', studentId: 's3', schoolId: SCHOOL, gradeLevel: '7', status: 'enrolled' },
    { entityType: 'ENROLLMENT', studentId: 's4', schoolId: SCHOOL, gradeLevel: '5', status: 'withdrawn' },
    { entityType: 'ENROLLMENT', studentId: 's5', schoolId: SCHOOL, gradeLevel: '5', status: 'enrolled' },
  ];
  function build(opts: { role?: string; scopeType?: string; exam?: any; rooms?: Record<string, any> } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async () => (opts.exam === undefined ? EXAM_ROW : opts.exam)),
      queryGSI: jest.fn().mockResolvedValue({ items: ENROLLMENTS, hasMore: false }),
      batchGetItems: jest.fn().mockResolvedValue([
        { studentId: 's1', firstName: 'Asha', lastName: 'Rai', studentNumber: 'S-1' },
        { studentId: 's2', firstName: 'Bina', lastName: 'Gurung', studentNumber: 'S-2' },
        { studentId: 's3', firstName: 'Chet', lastName: 'Lama', studentNumber: 'S-3' },
        { studentId: 's5', firstName: 'Dup', lastName: 'Record', studentNumber: 'S-5', mergedIntoStudentId: 's1' },
      ]),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: opts.scopeType ?? 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }) };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const rooms = opts.rooms ?? {
      [R1]: { locationId: R1, schoolId: SCHOOL, roomNumber: '101', buildingName: 'Main', capacity: 1, locationType: 'classroom' },
      [R2]: { locationId: R2, schoolId: SCHOOL, roomNumber: '102', capacity: 30, locationType: 'classroom' },
    };
    const identity: any = {
      getLocation: jest.fn(async (_s: string, id: string) => rooms[id] ?? null),
      getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School' }, urls: {} }),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('none')),
      getSchool: jest.fn().mockResolvedValue({ name: 'Sample School' }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      getAcademicYears: jest.fn().mockResolvedValue([]),
    };
    const issued = new IssuedDocumentsService(ddb, scope, {} as any, audit, identity, { docVerifyOn: async () => false, setStatus: async () => undefined } as any, {} as any, {} as never);
    const exams: any = { timetable: jest.fn().mockResolvedValue(TIMETABLE) };
    return { svc: new SeatPlanService(ddb, scope, audit, identity, issued, exams), ddb, audit, exams };
  }
  const q = (over: Record<string, unknown> = {}) => seatPlanQuerySchema.parse({ schoolId: SCHOOL, rooms: `${R1},${R2}`, ...over });

  it('is refused while acadSeatPlans is off, outside the school administration, and without whole-school access', async () => {
    expect(await code(build().svc.render(EXAM, q(), ctx))).toBe('SEAT_PLANS_DISABLED');
    flags({ acadSeatPlans: 'enforce' });
    expect(await code(build({ role: 'Teacher' }).svc.render(EXAM, q(), ctx))).toBe('SEAT_PLANS_FORBIDDEN');
    expect(await code(build({ scopeType: 'sections' }).svc.render(EXAM, q(), ctx))).toBe('SCHOOL_SCOPE_REQUIRED');
    expect(await code(build({ exam: null }).svc.render(EXAM, q(), ctx))).toBe('EXAM_NOT_FOUND');
    expect(await code(build({ exam: { ...EXAM_ROW, status: 'draft' } }).svc.render(EXAM, q(), ctx))).toBe('EXAM_NOT_SCHEDULED');
  });

  it('needs papers on the chosen day, known rooms with seats, and enough of them', async () => {
    flags({ acadSeatPlans: 'enforce' });
    expect(await code(build().svc.render(EXAM, q({ date: '2026-12-25' }), ctx))).toBe('NO_PAPERS_ON_DATE');
    expect(await code(build({ exam: { ...EXAM_ROW, gradeLevels: [] } }).svc.render(EXAM, q(), ctx))).toBe('EXAM_GRADES_UNKNOWN');
    expect(await code(build({ rooms: {} }).svc.render(EXAM, q(), ctx))).toBe('ROOM_NOT_FOUND');
    expect(await code(build({ rooms: { [R1]: { locationId: R1, schoolId: 'other', roomNumber: '9' } } }).svc.render(EXAM, q({ rooms: R1 }), ctx))).toBe('ROOM_NOT_FOUND');
    expect(await code(build({ rooms: { [R1]: { locationId: R1, schoolId: SCHOOL, roomNumber: '9' } } }).svc.render(EXAM, q({ rooms: R1 }), ctx))).toBe('ROOM_CAPACITY_UNKNOWN');
    expect(await code(build().svc.render(EXAM, q({ rooms: R1 }), ctx))).toBe('NOT_ENOUGH_SEATS');
    expect(await code(build().svc.render(EXAM, q({ rooms: R1, seatsPerRoom: '3' }), ctx))).toBe('ok');
  }, 30_000);

  it('seats only the grades sitting that day, enrolled and not merged, and audits the print', async () => {
    flags({ acadSeatPlans: 'enforce' });
    const { svc, audit, ddb } = build();
    const out = await svc.render(EXAM, q({ date: '2026-12-20' }), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(out.fileName).toBe('Third-Term-Exam_2026-12-20_seat-plan.pdf');
    expect(ddb.queryGSI.mock.calls[0][3]).toBe('ENROLLMENT#ay-1#');
    expect(ddb.batchGetItems.mock.calls[0][1].map((k: any) => k.entityKey)).toHaveLength(3);
    expect(audit.commit).toHaveBeenCalledWith(expect.anything(), ctx, [], [expect.objectContaining({
      action: 'EXAM_SEAT_PLAN_PRINTED', target: { type: 'exam', id: EXAM }, after: { date: '2026-12-20', roomIds: [R1, R2], students: 2 },
    })]);
  }, 30_000);
});
