/**
 * #2387 — the exam routine: the rows, who may print, the flag, the school,
 * the audit row and the PDF.
 */
import 'reflect-metadata';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { ExamRoutineService, routineRows } from './exam-routine.service';
import { ExamRoutineController } from './id-cards.controller';
import { IssuedDocumentsService } from './issued-documents.service';
import { buildExamTimetable } from '../exams/exam-timetable';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const EXAM = 'dddddddd-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const EXAM_ROW = { examId: EXAM, schoolId: SCHOOL, examName: 'Third Term Exam', status: 'scheduled', startDate: '2026-12-20', endDate: '2026-12-30', gradeLevels: ['5', '6'] };
const paper = (id: string, courseName: string, gradeLevels: string[], sittingDate?: string, startTime?: string) =>
  ({ examCourseId: id, courseId: id, courseName, gradeLevels, sittingDate, startTime });
const TIMETABLE = buildExamTimetable(EXAM_ROW, [
  paper('p1', 'English', ['5'], '2026-12-20', '10:00'),
  paper('p2', 'Science', ['6'], '2026-12-20', '10:00'),
  paper('p3', 'Mathematics', ['5', '6'], '2026-12-21', '10:00'),
  paper('p4', 'Drawing', ['6']),
]);

describe('routineRows', () => {
  it('one row per date and time, a column per grade, undated papers last', () => {
    expect(routineRows(TIMETABLE, ['5', '6'])).toEqual([
      { date: '2026-12-20', startTime: '10:00', subjects: ['English', 'Science'] },
      { date: '2026-12-21', startTime: '10:00', subjects: ['Mathematics', 'Mathematics'] },
      { subjects: ['', 'Drawing'] },
    ]);
  });
});

describe('ExamRoutineService', () => {
  function build(opts: { role?: string; scopeType?: string; exam?: any; timetable?: any } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.includes(SCHOOL) ? (opts.exam === undefined ? EXAM_ROW : opts.exam) : null)),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: opts.scopeType ?? 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }) };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const identity: any = {
      getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School' }, urls: {} }),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('none')),
      getSchool: jest.fn().mockResolvedValue({ name: 'Sample School' }),
      getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    };
    const issued = new IssuedDocumentsService(ddb, scope, {} as any, audit, identity, { docVerifyOn: async () => false } as any, {} as any, {} as never);
    const exams: any = { timetable: jest.fn().mockResolvedValue(opts.timetable ?? TIMETABLE) };
    return { svc: new ExamRoutineService(ddb, scope, audit, issued, exams), audit };
  }
  const q = { schoolId: SCHOOL };

  it('the route asks for students:view', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, ExamRoutineController.prototype.getExamRoutine)).toEqual({ resource: 'students', action: 'view' });
  });

  it('is refused while the flag is off, outside the school administration, and for another school\'s exam', async () => {
    expect(await code(build().svc.render(EXAM, q, ctx))).toBe('EXAM_ROUTINE_DISABLED');
    flags({ acadExamRoutinePdf: 'on' });
    expect(await code(build({ role: 'Teacher' }).svc.render(EXAM, q, ctx))).toBe('EXAM_ROUTINE_FORBIDDEN');
    expect(await code(build({ scopeType: 'sections' }).svc.render(EXAM, q, ctx))).toBe('SCHOOL_SCOPE_REQUIRED');
    expect(await code(build().svc.render(EXAM, { schoolId: 'aaaaaaaa-0000-4000-8000-000000000002' }, ctx))).toBe('EXAM_NOT_FOUND');
    expect(await code(build({ exam: { ...EXAM_ROW, status: 'draft' } }).svc.render(EXAM, q, ctx))).toBe('EXAM_NOT_SCHEDULED');
    expect(await code(build({ exam: { ...EXAM_ROW, gradeLevels: [] } }).svc.render(EXAM, q, ctx))).toBe('EXAM_GRADES_UNKNOWN');
    expect(await code(build({ timetable: buildExamTimetable(EXAM_ROW, [paper('p4', 'Drawing', ['6'])]) }).svc.render(EXAM, q, ctx))).toBe('NO_SITTINGS');
  });

  it('renders the PDF and audits the print', async () => {
    flags({ acadExamRoutinePdf: 'on' });
    const { svc, audit } = build();
    const out = await svc.render(EXAM, q, ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(out.fileName).toBe('Third-Term-Exam_routine.pdf');
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'EXAM_ROUTINE_PRINTED', target: { type: 'exam', id: EXAM } });
  }, 30_000);
});
