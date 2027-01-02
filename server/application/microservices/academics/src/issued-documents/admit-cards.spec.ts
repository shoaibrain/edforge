/**
 * #1782 — exam admit cards for a classroom: who may print, which exam and
 * grade, the papers on the card, the audit row before any photo read, and the PDF.
 */
import 'reflect-metadata';
import { admitCardsQuerySchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { AdmitCardsService, lastSittingDay, papersForGrade } from './admit-cards.service';
import { AdmitCardsController } from './id-cards.controller';
import { IdCardsService } from './id-cards.service';
import { IssuedDocumentsService } from './issued-documents.service';
import { buildExamTimetable } from '../exams/exam-timetable';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECTION = 'bbbbbbbb-0000-4000-8000-000000000001';
const EXAM = 'dddddddd-0000-4000-8000-000000000001';
const S1 = 'cccccccc-0000-4000-8000-000000000001';
const S2 = 'cccccccc-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const EXAM_ROW = { examId: EXAM, schoolId: SCHOOL, examName: 'Third Term Exam', status: 'scheduled', startDate: '2026-12-20', endDate: '2026-12-30', gradeLevels: ['5', '6'] };
const TIMETABLE = buildExamTimetable(EXAM_ROW, [
  { examCourseId: 'p2', courseId: 'c2', courseName: 'Science', sittingDate: '2026-12-22', startTime: '10:00', endTime: '13:00', gradeLevels: ['5'] },
  { examCourseId: 'p1', courseId: 'c1', courseName: 'English', sittingDate: '2026-12-20', startTime: '10:00', endTime: '13:00', gradeLevels: ['5', '6'] },
  { examCourseId: 'p3', courseId: 'c3', courseName: 'Optional Maths', sittingDate: '2026-12-21', gradeLevels: ['6'] },
  { examCourseId: 'p4', courseId: 'c4', courseCode: 'COMP', gradeLevels: ['5'] },
]);

const NO_CHECKS: any = { issue: jest.fn(async () => new Map()) };

describe('query and route', () => {
  it('needs the school and the classroom; at most 100 chosen students', () => {
    expect(admitCardsQuerySchema.parse({ schoolId: SCHOOL, sectionId: SECTION, students: `${S1},${S2}` })).toMatchObject({ students: [S1, S2] });
    expect(admitCardsQuerySchema.safeParse({ schoolId: SCHOOL }).success).toBe(false);
    expect(admitCardsQuerySchema.safeParse({ schoolId: SCHOOL, sectionId: SECTION, students: Array.from({ length: 101 }, () => S1).join(',') }).success).toBe(false);
  });

  it('the route asks for students:view', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, AdmitCardsController.prototype.getAdmitCards)).toEqual({ resource: 'students', action: 'view' });
  });
});

describe('papersForGrade', () => {
  it('keeps the grade\'s papers, dated in timetable order, then the undated ones', () => {
    expect(papersForGrade(TIMETABLE, '5')).toEqual([
      { subject: 'English', date: '2026-12-20', startTime: '10:00', endTime: '13:00' },
      { subject: 'Science', date: '2026-12-22', startTime: '10:00', endTime: '13:00' },
      { subject: 'COMP' },
    ]);
    expect(papersForGrade(TIMETABLE, '6').map((p) => p.subject)).toEqual(['English', 'Optional Maths']);
    expect(papersForGrade(TIMETABLE, '7')).toEqual([]);
  });
});

describe('AdmitCardsService', () => {
  function build(opts: { role?: string; inScope?: boolean; exam?: any; section?: any; course?: any; timetable?: any ; checks?: any } = {}) {
    const order: string[] = [];
    const section = opts.section === undefined ? { sectionId: SECTION, schoolId: SCHOOL, courseId: 'c5', courseName: 'Class 5', sectionNumber: 'A', gradeLevel: '5' } : opts.section;
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
        if (key.startsWith('EXAM') || key.toLowerCase().includes('exam')) return opts.exam === undefined ? EXAM_ROW : opts.exam;
        if (key.toUpperCase().includes('SECTION')) return section;
        return opts.course ?? null;
      }),
      queryGSI: jest.fn().mockResolvedValue({ items: [{ studentId: S2, studentName: 'B', rollNumber: '10' }, { studentId: S1, studentName: 'A', rollNumber: '2' }], hasMore: false }),
      batchGetItems: jest.fn().mockResolvedValue([
        { studentId: S1, firstName: 'Asha', lastName: 'Rai', studentNumber: 'S-1' },
        { studentId: S2, firstName: 'Bina', lastName: 'Gurung', studentNumber: 'S-2' },
      ]),
      query: jest.fn(async () => { order.push('photo-query'); return { items: [{ documentType: 'photo', schoolId: SCHOOL, status: 'ready', isActive: true, storageKey: 'k', fileSize: 100 }], hasMore: false }; }),
    };
    const scope: any = {
      resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }),
      isSectionInScope: jest.fn().mockReturnValue(opts.inScope ?? true),
    };
    const storage: any = { read: jest.fn().mockResolvedValue(new Uint8Array(PNG)) };
    const audit: any = { commit: jest.fn(async () => { order.push('audit'); return 'committed'; }) };
    const identity: any = {
      getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School' }, urls: {} }),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('none')),
      getSchool: jest.fn().mockResolvedValue({ name: 'Sample School' }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      getAcademicYears: jest.fn().mockResolvedValue([]),
    };
    const issued = new IssuedDocumentsService(ddb, scope, storage, audit, identity, { docVerifyOn: async () => false, setStatus: async () => undefined } as any, {} as any, {} as never);
    const idCards = new IdCardsService(ddb, scope, storage, audit, identity, issued, opts.checks ?? NO_CHECKS);
    const exams: any = { timetable: jest.fn().mockResolvedValue(opts.timetable ?? TIMETABLE) };
    return { svc: new AdmitCardsService(ddb, scope, audit, idCards, issued, exams, opts.checks ?? NO_CHECKS), ddb, audit, order, exams };
  }
  const q = (over: Record<string, unknown> = {}) => admitCardsQuerySchema.parse({ schoolId: SCHOOL, sectionId: SECTION, ...over });

  it('is refused while acadAdmitCards is off, for roles outside the school administration, and outside the caller scope', async () => {
    expect(await code(build().svc.render(EXAM, q(), ctx))).toBe('ADMIT_CARDS_DISABLED');
    flags({ acadAdmitCards: 'enforce' });
    expect(await code(build({ role: 'Teacher' }).svc.render(EXAM, q(), ctx))).toBe('ADMIT_CARDS_FORBIDDEN');
    expect(await code(build({ inScope: false }).svc.render(EXAM, q(), ctx))).toBe('SECTION_OUT_OF_SCOPE');
    expect(await code(build({ section: null }).svc.render(EXAM, q(), ctx))).toBe('SECTION_NOT_FOUND');
    expect(await code(build({ exam: null }).svc.render(EXAM, q(), ctx))).toBe('EXAM_NOT_FOUND');
    expect(await code(build({ exam: { ...EXAM_ROW, isActive: false } }).svc.render(EXAM, q(), ctx))).toBe('EXAM_NOT_FOUND');
  });

  it('needs a scheduled exam that the classroom\'s grade sits, with papers for it', async () => {
    flags({ acadAdmitCards: 'enforce' });
    expect(await code(build({ exam: { ...EXAM_ROW, status: 'draft' } }).svc.render(EXAM, q(), ctx))).toBe('EXAM_NOT_SCHEDULED');
    expect(await code(build({ exam: { ...EXAM_ROW, gradeLevels: ['8'] } }).svc.render(EXAM, q(), ctx))).toBe('SECTION_NOT_IN_EXAM');
    expect(await code(build({ exam: { ...EXAM_ROW, gradeLevels: [] } }).svc.render(EXAM, q(), ctx))).toBe('EXAM_GRADES_UNKNOWN');
    const noGrade = { sectionId: SECTION, schoolId: SCHOOL, courseId: 'c5', sectionNumber: 'A' };
    expect(await code(build({ section: noGrade, course: { gradeLevels: ['5', '6'] } }).svc.render(EXAM, q(), ctx))).toBe('SECTION_GRADE_UNKNOWN');
    expect(await code(build({ section: noGrade, course: { gradeLevels: ['5'] } }).svc.render(EXAM, q(), ctx))).toBe('ok');
    expect(await code(build({ timetable: buildExamTimetable(EXAM_ROW, []) }).svc.render(EXAM, q(), ctx))).toBe('NO_PAPERS_FOR_GRADE');
  });

  it('prints the classroom by roll number, writes the audit row before reading photos, and refuses a student from elsewhere', async () => {
    flags({ acadAdmitCards: 'enforce' });
    const { svc, audit, order } = build();
    const out = await svc.render(EXAM, q(), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(out.fileName).toBe('Class-5-A_Third-Term-Exam_admit-cards.pdf');
    expect(audit.commit).toHaveBeenCalledWith(expect.anything(), ctx, [], [expect.objectContaining({
      action: 'STUDENT_ADMIT_CARDS_PRINTED', target: { type: 'section', id: SECTION }, after: { examId: EXAM, studentIds: [S1, S2] },
    })]);
    expect(order[0]).toBe('audit');
    expect(await code(build().svc.render(EXAM, q({ students: 'cccccccc-0000-4000-8000-000000000009' }), ctx))).toBe('STUDENT_NOT_IN_SECTION');
  }, 30_000);

  it('gives each card a check code tied to the exam, standing until the last paper (#2386)', async () => {
    flags({ acadAdmitCards: 'enforce' });
    const checks: any = { issue: jest.fn(async (_c: unknown, holders: Array<{ studentId: string }>) => new Map(holders.map((h, i) => [h.studentId, { verifyUrl: `https://check.example.test/verify/t${i}`, cardNumber: `A${i}` }]))) };
    const out = await build({ checks }).svc.render(EXAM, q(), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    const [, holders, batch] = checks.issue.mock.calls[0];
    expect(holders.map((h: { studentId: string }) => h.studentId)).toEqual([S1, S2]);
    expect(batch).toMatchObject({ kind: 'admit_card', schoolId: SCHOOL, scope: EXAM });
  }, 30_000);

  it('a card stands until the last dated paper, and has no end while any paper is undated', () => {
    expect(lastSittingDay([{ subject: 'A', date: '2027-02-12' }, { subject: 'B', date: '2027-02-10' }])).toBe('2027-02-12');
    expect(lastSittingDay([{ subject: 'A', date: '2027-02-12' }, { subject: 'B' }])).toBeUndefined();
    expect(lastSittingDay([])).toBeUndefined();
  });

  it('records who has a card, adding to an earlier print, and still prints when that record fails', async () => {
    flags({ acadAdmitCards: 'enforce' });
    const { svc, ddb } = build();
    ddb.putItem = jest.fn();
    await svc.render(EXAM, q(), ctx);
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ entityKey: `ADMIT_PRINT#${SCHOOL}#${EXAM}#${SECTION}`, entityType: 'ADMIT_CARD_PRINT', studentIds: [S1, S2] });
    ddb.putItem.mockRejectedValue(new Error('down'));
    await expect(svc.render(EXAM, q(), ctx)).resolves.toMatchObject({ fileName: 'Class-5-A_Third-Term-Exam_admit-cards.pdf' });
  }, 30_000);

  it('keeps the earlier students when only some are printed again', async () => {
    flags({ acadAdmitCards: 'enforce' });
    const { svc, ddb } = build();
    const read = ddb.getItem.getMockImplementation();
    ddb.getItem.mockImplementation(async (...args: unknown[]) => (String(args[2]).startsWith('ADMIT_PRINT#') ? { studentIds: [S1, S2] } : read(...args)));
    ddb.putItem = jest.fn();
    await svc.render(EXAM, q({ students: S2 }), ctx);
    expect(ddb.putItem.mock.calls[0][1].studentIds).toEqual([S1, S2]);
  }, 30_000);

  it('says which classrooms are printed, counting a student once', async () => {
    flags({ acadAdmitCards: 'enforce' });
    const { svc, ddb } = build();
    ddb.query = jest.fn().mockResolvedValue({ items: [
      { sectionId: 'a', studentIds: [S1, S2], printedAt: 't1' }, { sectionId: 'b', studentIds: [S2], printedAt: 't2' },
    ] });
    await expect(svc.printStatus(EXAM, SCHOOL, ctx)).resolves.toEqual({
      printed: [{ sectionId: 'a', students: 2, printedAt: 't1' }, { sectionId: 'b', students: 1, printedAt: 't2' }], students: 2,
    });
    expect(ddb.query.mock.calls[0][2]).toBe(`ADMIT_PRINT#${SCHOOL}#${EXAM}#`);
  });

  it.each(['Teacher', 'Staff', 'Accountant', 'Counselor', 'Nurse', 'Parent', 'Student'])('does not tell %s what is printed', async (role) => {
    flags({ acadAdmitCards: 'enforce' });
    expect(await code(build({ role }).svc.printStatus(EXAM, SCHOOL, ctx))).toBe('ADMIT_CARDS_FORBIDDEN');
  });

  it('has no print status while acadAdmitCards is off', async () => {
    expect(await code(build().svc.printStatus(EXAM, SCHOOL, ctx))).toBe('ADMIT_CARDS_DISABLED');
  });
});
