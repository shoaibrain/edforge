import { activeStudentIds, countActiveStudents } from './active-students';

type Row = Parameters<typeof countActiveStudents>[0][number];
const row = (studentId: string, status: string, entryDate: string, extra: Partial<Row> = {}): Row =>
  ({ studentId, status, entryDate, enrollmentDate: entryDate, ...extra }) as Row;

describe('countActiveStudents (#1958 active-student definition)', () => {
  it('counts enrolled, active and suspended students, each once', () => {
    expect(countActiveStudents([row('a', 'enrolled', '2026-04-14'), row('b', 'active', '2026-04-14'), row('c', 'suspended', '2026-04-14')])).toBe(3);
  });

  it('does not count pending, withdrawn, transferred, graduated, expelled or completed', () => {
    const statuses = ['pending', 'withdrawn', 'transferred', 'graduated', 'expelled', 'completed'];
    expect(countActiveStudents(statuses.map((s, i) => row(`s${i}`, s, '2026-04-14')))).toBe(0);
  });

  it('counts a withdrawn-then-readmitted student once, from the newer enrolled row', () => {
    const ids = activeStudentIds([row('a', 'withdrawn', '2026-04-14'), row('a', 'enrolled', '2026-09-01')]);
    expect([...ids]).toEqual(['a']);
  });

  it('does not count a student whose latest row is a withdrawal after an enrolled row', () => {
    expect(countActiveStudents([row('a', 'enrolled', '2026-04-14'), row('a', 'withdrawn', '2026-09-01')])).toBe(0);
  });

  it('counts a student promoted into next year once, not once per year', () => {
    expect(countActiveStudents([row('a', 'enrolled', '2026-04-14'), row('a', 'enrolled', '2027-04-14')])).toBe(1);
  });

  it('ignores a provisional next-year row until it is flipped to enrolled', () => {
    expect(countActiveStudents([row('a', 'enrolled', '2026-04-14'), row('a', 'provisional', '2027-04-14')])).toBe(1);
    expect(countActiveStudents([row('b', 'graduated', '2026-04-14'), row('b', 'provisional', '2027-04-14')])).toBe(0);
  });

  it('counts a student once across two schools of the tenant', () => {
    expect(countActiveStudents([row('a', 'enrolled', '2026-04-14'), row('a', 'enrolled', '2026-04-14')])).toBe(1);
  });

  it('breaks an entry-date tie in favour of the active row', () => {
    expect(countActiveStudents([row('a', 'withdrawn', '2026-04-14'), row('a', 'enrolled', '2026-04-14')])).toBe(1);
  });

  it('leaves out test records, on the enrollment or on the student', () => {
    expect(countActiveStudents([row('a', 'enrolled', '2026-04-14', { isTestRecord: true }), row('b', 'enrolled', '2026-04-14')], new Set(['b']))).toBe(0);
  });

  it('an empty tenant counts zero', () => {
    expect(countActiveStudents([])).toBe(0);
  });
});
