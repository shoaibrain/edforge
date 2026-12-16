import { examSetupWarnings, type ExamSetupExam, type TermSpan } from './exam-setup-warnings';

const exam = (over: Partial<ExamSetupExam> = {}): ExamSetupExam => ({
  examId: 'e1',
  examName: 'Second Terminal',
  startDate: '2027-01-10',
  endDate: '2027-01-20',
  gradeLevels: ['4', '5'],
  ...over,
});

const terms: TermSpan[] = [
  { termId: 't1', name: 'First', endDate: '2026-08-30' },
  { termId: 't2', name: 'Second', endDate: '2026-12-30' },
  { termId: 't3', name: 'Third', endDate: '2027-04-10' },
];

const run = (over: Partial<Parameters<typeof examSetupWarnings>[0]> = {}) =>
  examSetupWarnings({ exam: exam(), others: [], examType: 'terminal', termId: 't3', terms, ...over }).map((w) => w.code);

describe('examSetupWarnings', () => {
  it('is quiet for a clean exam', () => {
    expect(run()).toEqual([]);
  });

  it('flags a duplicate name ignoring case and spacing, but not the exam itself', () => {
    expect(run({ others: [exam({ examId: 'e2', examName: ' second  TERMINAL ', startDate: '2027-03-01', endDate: '2027-03-05' })] })).toEqual(['EXAM_NAME_DUPLICATE']);
    expect(run({ others: [exam()] })).toEqual([]);
  });

  it('flags overlapping dates only when grades are shared', () => {
    const other = exam({ examId: 'e2', examName: 'Other', startDate: '2027-01-20', endDate: '2027-01-25', gradeLevels: ['5', '6'] });
    expect(run({ others: [other] })).toEqual(['EXAM_DATES_OVERLAP']);
    expect(run({ others: [{ ...other, gradeLevels: ['8'] }] })).toEqual([]);
    expect(run({ others: [{ ...other, startDate: '2027-01-21' }] })).toEqual([]);
  });

  it('treats a missing grade list as every grade', () => {
    const other = exam({ examId: 'e2', examName: 'Other', gradeLevels: undefined });
    expect(run({ others: [other] })).toEqual(['EXAM_DATES_OVERLAP']);
  });

  it('flags a Final exam in a term that is not the last', () => {
    expect(run({ examType: 'final', termId: 't2' })).toEqual(['EXAM_FINAL_NOT_LAST_TERM']);
    expect(run({ examType: 'final', termId: 't3' })).toEqual([]);
    expect(run({ examType: 'terminal', termId: 't2' })).toEqual([]);
  });

  it('skips the term check when terms are unknown or inactive', () => {
    expect(run({ examType: 'final', termId: 't2', terms: null })).toEqual([]);
    expect(run({ examType: 'final', termId: 't2', terms: terms.map((t) => (t.termId === 't3' ? { ...t, isActive: false } : t)) })).toEqual([]);
  });
});
