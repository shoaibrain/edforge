/**
 * #1858 B7 — grade-sheets and transcripts read only published, live result
 * cards of the student's enrollments at the school.
 */
import { ResultPapersService, cumulativeGpaOf, gradeSheetFormat } from './result-papers.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

const card = (id: string, patch: Record<string, unknown> = {}) => ({
  cardId: id, enrollmentId: 'en-1', examId: 'ex-1', termId: 'tm-1', academicYearId: 'y-2083', schoolId: SCHOOL, studentId: STUDENT, tenantId: 't',
  studentIdentity: { legalName: 'Asha Rai', gradeLevel: 'Class 10' },
  courseScores: [
    { courseId: 'c-sci', examCourseId: 'ec', courseName: 'Science', rawScore: 80, maxMarks: 100, grade: 'A', gpa: 3.6, isPassing: true,
      components: [{ code: 'TH', label: 'Theory', fullMarks: 75, passMarks: 27, obtained: 60, pass: true }, { code: 'PR', fullMarks: 25, passMarks: 10, obtained: 20, pass: true }] },
    { courseId: 'c-eng', examCourseId: 'ec', courseName: 'English', rawScore: 0, maxMarks: 100, grade: 'NG', gpa: 0, isPassing: false, notGraded: true },
  ],
  totalScore: 80, totalMaxMarks: 200, termGpa: 3.6, overallGrade: 'A', status: 'published', publishedAt: '2026-12-10T00:00:00Z', isTerminalExam: true, isActive: true,
  ...patch,
});

function build(opts: { enrollments?: any[]; cards?: Record<string, any[]>; archetype?: string } = {}) {
  const enrollments = opts.enrollments ?? [{ enrollmentId: 'en-1', schoolId: SCHOOL, tenantId: 't' }];
  const cards = opts.cards ?? { 'en-1': [card('rc-1')] };
  const ddb: any = {
    queryGSI: jest.fn(async (_c: unknown, _i: string, pk: string) => {
      if (pk === STUDENT) return { items: enrollments, hasMore: false };
      return { items: cards[pk.replace('enrollment#', '')] ?? [], hasMore: false };
    }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.includes('COURSE') && key.includes('c-sci')) return { courseName: 'Science', credits: 4 };
      if (key.includes('EXAM')) return { examName: 'Final exam' };
      return null;
    }),
  };
  const identity: any = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y-2082', name: '2082', startDate: '2025-04-14' }, { yearId: 'y-2083', name: '2083', startDate: '2026-04-14' }]) };
  const svc = new ResultPapersService(ddb, identity);
  (svc as any).metadataReader = { getArchetype: jest.fn().mockResolvedValue(opts.archetype) };
  return { svc, ddb };
}

describe('gradeSheetFormat', () => {
  it('reads the school label at the reporting boundary: 10 is SEE, 11 and 12 are NEB, the rest the school layout', () => {
    expect(gradeSheetFormat('Class 10')).toBe('see');
    expect(gradeSheetFormat('10')).toBe('see');
    expect(gradeSheetFormat('11')).toBe('neb');
    expect(gradeSheetFormat('Grade 12')).toBe('neb');
    expect(gradeSheetFormat('8')).toBe('school');
    expect(gradeSheetFormat('UKG')).toBe('school');
    expect(gradeSheetFormat(undefined)).toBe('school');
  });
});

describe('cumulativeGpaOf', () => {
  it('weights by credit hours when every graded subject has them, else averages the yearly GPAs', () => {
    const weighted = [
      { subjects: [{ name: 'A', grade: 'A', gradePoint: 4, creditHours: 4 }, { name: 'B', grade: 'C', gradePoint: 2, creditHours: 1 }, { name: 'C', grade: 'NG', notGraded: true }], gpa: 3 },
      { subjects: [{ name: 'A', grade: 'B', gradePoint: 3, creditHours: 5 }], gpa: 3 },
    ];
    expect(cumulativeGpaOf(weighted)).toBe(3.3);
    const mixed = [{ subjects: [{ name: 'A', grade: 'A', gradePoint: 4 }], gpa: 4 }, { subjects: [{ name: 'B', grade: 'B', gradePoint: 3, creditHours: 2 }], gpa: 3 }];
    expect(cumulativeGpaOf(mixed)).toBe(3.5);
    expect(cumulativeGpaOf([{ subjects: [] }])).toBeUndefined();
  });
});

describe('ResultPapersService', () => {
  it('a grade-sheet prints the card: credits from the course, parts, and absent subjects without a grade point', async () => {
    const { svc } = build();
    const out = await svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx);
    expect(out.format).toBe('see');
    expect(out.term).toMatchObject({ academicYear: '2083', gradeLevel: 'Class 10', examName: 'Final exam', gpa: 3.6, finalGrade: 'A' });
    expect(out.term.subjects[0]).toEqual({ name: 'Science', creditHours: 4, grade: 'A', gradePoint: 3.6, parts: [{ label: 'Theory', obtained: 60, fullMarks: 75 }, { label: 'PR', obtained: 20, fullMarks: 25 }] });
    expect(out.term.subjects[1]).toEqual({ name: 'English', grade: 'NG', notGraded: true });
  });

  it('a draft, deleted, other-school or other-student card is not printed', async () => {
    for (const patch of [{ status: 'draft' }, { isActive: false }, { schoolId: 'other' }, { studentId: 'other' }, { tenantId: 'other' }]) {
      const { svc } = build({ cards: { 'en-1': [card('rc-1', patch)] } });
      expect(await code(svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx))).toBe('RESULT_CARD_NOT_PUBLISHED');
    }
  });

  it('a card of a publish run that is not released is not printed', async () => {
    const { svc, ddb } = build({ cards: { 'en-1': [card('rc-1', { publishRunId: 'r1' })] } });
    ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key.startsWith('RESULT_PUBLISH_RUN#') ? { runId: 'r1', state: 'open' } : null));
    expect(await code(svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx))).toBe('RESULT_CARD_NOT_PUBLISHED');
  });

  it('enrollments at another school are not read', async () => {
    const { svc, ddb } = build({ enrollments: [{ enrollmentId: 'en-9', schoolId: 'other', tenantId: 't' }] });
    expect(await code(svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx))).toBe('RESULT_CARD_NOT_PUBLISHED');
    expect(ddb.queryGSI).toHaveBeenCalledTimes(1);
  });

  it('a division-scheme card prints no GPA line', async () => {
    const { svc } = build({ cards: { 'en-1': [card('rc-1', { division: 'First' })] } });
    const out = await svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx);
    expect(out.term.gpa).toBeUndefined();
    expect(out.term.finalGrade).toBeUndefined();
  });

  it('a transcript keeps the latest final result per year, oldest year first, with the credit-weighted cumulative GPA', async () => {
    const { svc } = build({
      enrollments: [{ enrollmentId: 'en-1', schoolId: SCHOOL, tenantId: 't' }, { enrollmentId: 'en-0', schoolId: SCHOOL, tenantId: 't' }],
      cards: {
        'en-1': [card('rc-1', { termGpa: 3.6 }), card('rc-1b', { termGpa: 3.8, publishedAt: '2026-12-12T00:00:00Z' }), card('rc-mid', { isTerminalExam: false, termGpa: 1 })],
        'en-0': [card('rc-0', { academicYearId: 'y-2082', termGpa: 3.0, studentIdentity: { legalName: 'Asha Rai', gradeLevel: '9' } })],
      },
    });
    const out = await svc.transcript({} as any, SCHOOL, STUDENT, ctx);
    expect(out.years.map((y) => y.academicYear)).toEqual(['2082', '2083']);
    expect(out.years.map((y) => y.gpa)).toEqual([3.0, 3.8]);
    expect(out.cumulativeGpa).toBe(3.6);
  });

  describe('a result with an NG subject', () => {
    const scoredNg = () => card('rc-1', { courseScores: [
      { courseId: 'c-sci', examCourseId: 'ec', courseName: 'Science', rawScore: 80, maxMarks: 100, grade: 'A', gpa: 3.6, isPassing: true },
      { courseId: 'c-eng', examCourseId: 'ec', courseName: 'English', rawScore: 20, maxMarks: 100, grade: 'NG', gpa: 0, isPassing: false },
    ], termGpa: 1.8 });

    it('prints no grade point for that subject and no GPA for a Nepal school', async () => {
      const { svc } = build({ archetype: 'PABSON', cards: { 'en-1': [scoredNg()] } });
      const sheet = await svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx);
      expect(sheet.term.gpa).toBeUndefined();
      expect(sheet.term.finalGrade).toBe('A');
      expect(sheet.term.subjects.map((s) => s.gradePoint)).toEqual([3.6, undefined]);
      const transcript = await svc.transcript({} as any, SCHOOL, STUDENT, ctx);
      expect(transcript.cumulativeGpa).toBeUndefined();
      expect(transcript.years[0].gpa).toBeUndefined();
    });

    it('refuses the paper when the kind of school cannot be read, only where an NG subject needs it', async () => {
      const failing = jest.fn().mockRejectedValue(new Error('AccessDenied'));
      const { svc } = build({ cards: { 'en-1': [scoredNg()] } });
      (svc as any).metadataReader = { getArchetype: failing };
      expect(await code(svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx))).toBe('SCHOOL_PROFILE_UNAVAILABLE');
      expect(await code(svc.transcript({} as any, SCHOOL, STUDENT, ctx))).toBe('SCHOOL_PROFILE_UNAVAILABLE');

      const clean = build({ cards: { 'en-1': [card('rc-1', { courseScores: [] })] } }).svc;
      (clean as any).metadataReader = { getArchetype: failing };
      failing.mockClear();
      expect(await code(clean.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx))).toBe('ok');
      expect(failing).not.toHaveBeenCalled();
    });

    it('prints as before for any other school', async () => {
      const { svc } = build({ archetype: 'GENERIC', cards: { 'en-1': [scoredNg()] } });
      const sheet = await svc.gradeSheet({} as any, SCHOOL, STUDENT, 'rc-1', ctx);
      expect(sheet.term.gpa).toBe(1.8);
      expect(sheet.term.subjects.map((s) => s.gradePoint)).toEqual([3.6, 0]);
      expect((await svc.transcript({} as any, SCHOOL, STUDENT, ctx)).cumulativeGpa).toBeDefined();
    });
  });

  it('a transcript with no published final result is refused', async () => {
    const { svc } = build({ cards: { 'en-1': [card('rc-1', { isTerminalExam: false })] } });
    expect(await code(svc.transcript({} as any, SCHOOL, STUDENT, ctx))).toBe('NO_PUBLISHED_RESULTS');
  });
});
