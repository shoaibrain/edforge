import { classify, parseArgs, candidateToCsv, type EnrollmentRow } from './academics-unmarked-enrollments-report';

const row = (over: Partial<EnrollmentRow>): EnrollmentRow => ({
  enrollmentId: 'e-1',
  studentId: 's-1',
  schoolId: 'sch-1',
  academicYearId: 'y-1',
  enrollmentType: 'new',
  entryDate: '2026-07-02',
  createdAt: '2026-07-10T08:00:00.000Z',
  ...over,
});

describe('unmarked enrollment report', () => {
  it('a new row written on its entry day is a likely import', () => {
    expect(classify([row({ createdAt: '2026-07-02T04:00:00.000Z' })])).toEqual([
      expect.objectContaining({ finding: 'LIKELY_IMPORT', enrollmentId: 'e-1', entryDate: '2026-07-02' }),
    ]);
  });

  it('another unmarked new or transfer row entered after the year began is an unmarked joiner', () => {
    const starts = new Map([['y-1', '2026-01-01']]);
    expect(classify([row({}), row({ enrollmentId: 'e-2', enrollmentType: 'transfer', createdAt: '2026-07-02T00:00:00Z' })], starts))
      .toEqual([
        expect.objectContaining({ finding: 'UNMARKED_JOINER', enrollmentId: 'e-1' }),
        expect.objectContaining({ finding: 'UNMARKED_JOINER', enrollmentId: 'e-2' }),
      ]);
  });

  it('marked rows, returning students and start-of-year entries are left out', () => {
    const starts = new Map([['y-1', '2026-07-02']]);
    expect(classify([
      row({ entrySource: 'admission' }),
      row({ entrySource: 'import', createdAt: '2026-07-02T00:00:00Z' }),
      row({ enrollmentType: 'returning' }),
      row({ enrollmentType: 're_enrollment' }),
      row({ entryDate: '2026-07-02' }),
      row({ entryDate: undefined, enrollmentDate: undefined }),
    ], starts)).toEqual([]);
  });

  it('falls back to enrollmentDate when there is no entryDate', () => {
    expect(classify([row({ entryDate: undefined, enrollmentDate: '2026-07-10' })])).toEqual([
      expect.objectContaining({ finding: 'LIKELY_IMPORT', entryDate: '2026-07-10' }),
    ]);
  });

  it('CSV rows end with an empty disposition column', () => {
    const [c] = classify([row({ createdAt: '2026-07-02T00:00:00Z' })]);
    expect(candidateToCsv(c)).toBe('LIKELY_IMPORT,e-1,sch-1,s-1,y-1,2026-07-02,entry date 2026-07-02 is the day the row was written,');
  });

  describe('parseArgs', () => {
    const base = ['--table', 't', '--region', 'r'];
    it('requires one tenant and refuses --all-tenants', () => {
      expect(() => parseArgs(base)).toThrow('--tenant');
      expect(() => parseArgs([...base, '--tenant', 'x', '--all-tenants'])).toThrow('not supported');
    });
    it('reads year starts', () => {
      expect(parseArgs([...base, '--tenant', 'x', '--year-start', 'y-1=2026-01-01']).yearStarts.get('y-1')).toBe('2026-01-01');
      expect(() => parseArgs([...base, '--tenant', 'x', '--year-start', 'bad'])).toThrow('--year-start');
    });
  });
});
