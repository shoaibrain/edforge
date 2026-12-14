/**
 * Golden vectors for the metric contract (docs/decisions/attendance-metric-contract.md,
 * #1655). Each expected number is the hand calculation written in the contract.
 */
import {
  classifyAttendanceRecords,
  expectedDatesFor,
  iemisWholeDays,
  membersInWindow,
  resolveAttendanceMembership,
  studentAttendanceMetrics,
  sumAttendanceMetrics,
} from '../attendance-metrics';
import { attendanceCountingPolicySchema } from '../../schemas/common-policies';

const WEEK = ['2026-04-12', '2026-04-13', '2026-04-14', '2026-04-15', '2026-04-16'];
const marks = (statuses: Array<string | null>) =>
  statuses.flatMap((status, i) => (status ? [{ date: WEEK[i], status }] : []));

describe('F1 five students over five days', () => {
  const s1 = studentAttendanceMetrics(WEEK, marks(['present', 'present', 'present', 'present', 'present']));
  const s2 = studentAttendanceMetrics(WEEK, marks(['present', 'absent', 'present', 'absent', 'present']));
  const s3 = studentAttendanceMetrics(WEEK, marks(['present', 'half_day', 'half_day', 'present', 'excused']));
  const s4 = studentAttendanceMetrics(WEEK, marks(['present', 'tardy', 'early_departure', null, null]));
  const s5 = studentAttendanceMetrics(WEEK, []);

  it('per student', () => {
    expect(s1).toMatchObject({ expectedDays: 5, recordedDays: 5, attendedDays: 5, expectedRate: 100, markedRate: 100, coveragePct: 100 });
    expect(s2).toMatchObject({ attendedDays: 3, presentDays: 3, absentDays: 2, expectedRate: 60, markedRate: 60, coveragePct: 100 });
    expect(s3).toMatchObject({ attendedDays: 3, presentDays: 4, excusedDays: 1, halfDays: 2, expectedRate: 60, markedRate: 60 });
    expect(s4).toMatchObject({ recordedDays: 3, attendedDays: 3, expectedRate: 60, markedRate: 100, coveragePct: 60 });
    expect(s5).toMatchObject({ expectedDays: 5, recordedDays: 0, attendedDays: 0, expectedRate: 0, markedRate: null, coveragePct: 0 });
  });

  it('totals are sums, rates from the sums', () => {
    expect(sumAttendanceMetrics([s1, s2, s3, s4, s5])).toMatchObject({
      expectedDays: 25, recordedDays: 18, attendedDays: 14, expectedRate: 56, markedRate: 77.8, coveragePct: 72,
    });
  });
});

describe('F2 one marked day of 22', () => {
  const days = Array.from({ length: 22 }, (_, i) => `2026-05-${String(i + 1).padStart(2, '0')}`);
  it('is 4.5% expected, 100% marked, 4.5% coverage', () => {
    expect(studentAttendanceMetrics(days, [{ date: days[0], status: 'present' }])).toMatchObject({
      expectedDays: 22, recordedDays: 1, attendedDays: 1, expectedRate: 4.5, markedRate: 100, coveragePct: 4.5,
    });
  });
});

describe('F3 no expected days, no recorded days, off-calendar records', () => {
  it('rates are null, never 0, when nothing is expected', () => {
    expect(studentAttendanceMetrics([], [{ date: '2026-04-18', status: 'present' }])).toMatchObject({
      expectedDays: 0, recordedDays: 0, offCalendarRecords: 1, expectedRate: null, markedRate: null, coveragePct: null,
    });
    expect(sumAttendanceMetrics([])).toMatchObject({ expectedRate: null, markedRate: null, coveragePct: null });
  });

  it('a date with two records counts once at its best weight', () => {
    expect(studentAttendanceMetrics(WEEK.slice(0, 1), [
      { date: WEEK[0], status: 'absent' }, { date: WEEK[0], status: 'half_day' },
    ])).toMatchObject({ recordedDays: 1, attendedDays: 0.5 });
  });
});

describe('F4 policy overrides', () => {
  it('excused present_for_rate counts 1 and stays excused', () => {
    const policy = attendanceCountingPolicySchema.parse({ excusedTreatment: 'present_for_rate' });
    expect(studentAttendanceMetrics(WEEK.slice(0, 1), [{ date: WEEK[0], status: 'excused' }], policy))
      .toMatchObject({ attendedDays: 1, excusedDays: 1, presentDays: 0 });
  });
  it('a school weight for half day applies', () => {
    const policy = attendanceCountingPolicySchema.parse({ partialDayWeights: { half_day: 0.25 } });
    expect(studentAttendanceMetrics(WEEK.slice(0, 2), marks(['half_day', 'half_day']), policy)).toMatchObject({ attendedDays: 0.5 });
  });
});

describe('F5 IEMIS whole days, half up', () => {
  it.each([[2.5, 3], [2.4, 2], [0.5, 1], [3, 3], [0, 0], [14.5, 15]])('%p -> %p', (input, out) => {
    expect(iemisWholeDays(input)).toBe(out);
  });
});

describe('F6 membership and anomalies (#1670)', () => {
  const membership = resolveAttendanceMembership([
    { studentId: 'A', status: 'enrolled', entryDate: '2026-04-01' },
    { studentId: 'B', status: 'withdrawn', entryDate: '2026-04-01', exitWithdrawDate: '2026-04-14' },
    { studentId: 'C', status: 'pending', entryDate: '2026-04-01' },
    { studentId: 'D', status: 'enrolled', entryDate: '2026-04-01', isTestRecord: true },
    { studentId: 'E', status: 'enrolled', entryDate: '2026-04-01' },
    { studentId: 'F', status: 'withdrawn', entryDate: '2026-04-01' },
    { studentId: 'G', status: 'transferred', entryDate: '2026-04-15', exitWithdrawDate: '2026-04-30' },
    { studentId: 'H', status: 'provisional', entryDate: '2026-04-01' },
    { studentId: 'H', status: 'enrolled', entryDate: '2026-04-01' },
    { studentId: 'I', status: 'suspended', entryDate: '2026-04-01' },
    { studentId: 'J', status: 'expelled', entryDate: '2026-04-01', exitWithdrawDate: '2026-04-12' },
    { studentId: 'K', status: 'enrolled', entryDate: '2026-04-01', isActive: false },
  ], { testStudentIds: ['E'] });

  it('classifies every enrollment category', () => {
    expect(membersInWindow(membership, { from: WEEK[0], to: WEEK[4] }).map((m) => m.studentId).sort())
      .toEqual(['A', 'B', 'G', 'H', 'I', 'J']);
    expect([...membership.testStudentIds].sort()).toEqual(['D', 'E']);
    expect([...membership.pendingStudentIds]).toEqual(['C']);
    expect([...membership.undatedExitStudentIds]).toEqual(['F']);
  });

  it('expected days follow each span', () => {
    const exp = (id: string) => expectedDatesFor(WEEK, membership.students.get(id)!.spans).length;
    expect([exp('A'), exp('B'), exp('G'), exp('J')]).toEqual([5, 3, 2, 1]);
  });

  it('orphan, out-of-span and test records never count', () => {
    const c = classifyAttendanceRecords([
      { studentId: 'A', date: WEEK[0] },
      { studentId: 'X', date: WEEK[0] },
      { studentId: 'B', date: WEEK[3] },
      { studentId: 'G', date: WEEK[1] },
      { studentId: 'E', date: WEEK[0] },
      { studentId: 'C', date: WEEK[0] },
    ], membership);
    expect(c.inSpan.map((r) => r.studentId)).toEqual(['A']);
    expect(c.orphan.map((r) => r.studentId)).toEqual(['X', 'C']);
    expect(c.outOfSpan.map((r) => r.studentId)).toEqual(['B', 'G']);
    expect(c.test.map((r) => r.studentId)).toEqual(['E']);
  });
});
