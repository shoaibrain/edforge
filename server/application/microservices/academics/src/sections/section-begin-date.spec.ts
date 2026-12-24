import { assertBeginDate, recordsBefore } from './section-begin-date';

const context = { userId: 'u', tenantId: 't', jwtToken: 'j' } as any;
const section = { sectionId: 's1', courseId: 'c1', academicYearId: 'y1' } as any;
const identity = {
  getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  getAcademicYear: jest.fn().mockResolvedValue({ startDate: '2025-04-01', endDate: '2026-03-31' }),
  getAcademicSession: jest.fn().mockResolvedValue({ beginDate: '2025-08-01', endDate: '2025-12-31' }),
} as any;

const check = (beginDate: string, over: object = {}, joined = '2025-04-10') =>
  assertBeginDate(identity, context, 'sch', { ...section, ...over }, { entryDate: joined }, beginDate);
const code = (p: Promise<unknown>) => p.then(() => null, (e) => e.getResponse().code);

describe('assertBeginDate', () => {
  it('takes a day inside the year, on or after the student joined', async () => {
    await expect(check('2025-04-10')).resolves.toBeUndefined();
  });

  it('refuses a day in the future, outside the term, or before the student joined', async () => {
    expect(await code(check('2999-01-01'))).toBe('SECTION_BEGIN_DATE_INVALID');
    expect(await code(check('2025-03-31', {}, '2025-01-01'))).toBe('SECTION_BEGIN_DATE_INVALID');
    expect(await code(check('2025-04-09'))).toBe('SECTION_BEGIN_DATE_INVALID');
    expect(await code(check('2025-06-01', { termId: 'term' }))).toBe('SECTION_BEGIN_DATE_INVALID');
  });

  it('refuses when the term has no dates', async () => {
    identity.getAcademicYear.mockResolvedValueOnce({});
    expect(await code(check('2025-05-01'))).toBe('SECTION_BEGIN_DATE_INVALID');
  });
});

describe('recordsBefore', () => {
  const ddb = (rows: { attendance?: object[]; grades?: object[]; scores?: object[] }, paper?: object) => ({
    queryGSI: jest.fn(async (_c, _i, _pk, prefix: string) => ({
      items: prefix.startsWith('SEC_ATTEND') ? rows.attendance ?? [] : prefix.startsWith('GRADE') ? rows.grades ?? [] : rows.scores ?? [],
    })),
    getItem: jest.fn().mockResolvedValue(paper),
  }) as any;
  const run = (db: any) => recordsBefore(db, {} as any, 't', section, 'st', '2025-06-01');

  it('finds attendance in this classroom before the day, not in another or on it', async () => {
    expect(await run(ddb({ attendance: [{ sectionId: 's1', date: '2025-05-31' }] }))).toBe('attendance');
    expect(await run(ddb({ attendance: [{ sectionId: 's2', date: '2025-05-31' }, { sectionId: 's1', date: '2025-06-01' }] }))).toBeNull();
  });

  it('finds gradebook and exam marks of this course before the day', async () => {
    expect(await run(ddb({ grades: [{ courseId: 'c1', assignments: [{ dueDate: '2025-05-01' }] }] }))).toBe('marks');
    const score = [{ examId: 'e', examCourseId: 'ec', enteredAt: '2025-07-01T00:00:00Z' }];
    expect(await run(ddb({ scores: score }, { courseId: 'c1', sittingDate: '2025-05-20' }))).toBe('marks');
    expect(await run(ddb({ scores: score }, { courseId: 'c2', sittingDate: '2025-05-20' }))).toBeNull();
    expect(await run(ddb({ scores: [{ ...score[0], isActive: false }] }, { courseId: 'c1', sittingDate: '2025-05-20' }))).toBeNull();
  });
});
