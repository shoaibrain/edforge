/**
 * A half day counts by the school's half-day weight everywhere the percentage
 * is shown or used, although the school-day row itself says `present`.
 */
import { AttendanceService, computeStudentAttendanceRate, weighSchoolDays } from './attendance.service';
import { countedStatus, markHalfDays } from './counted-day';
import { measureAbsence } from './absence-measure';
import { SchoolAttendancDerivationService } from '../common/services/school-attendance-derivation.service';
import { PLATFORM_ATTENDANCE_COUNTING_POLICY as POLICY } from '@aibrains/shared-types';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;

const HALF = { date: '2026-05-01', status: 'present' as const, halfDay: true };
const FULL = { date: '2026-05-04', status: 'present' as const };

describe('one weight for a school day', () => {
  it('a half day is half in every calculation', () => {
    expect(weighSchoolDays([HALF, FULL], POLICY).rate).toBe(75);
    expect(computeStudentAttendanceRate('s1', [HALF, FULL], POLICY, 'daily_presence').rate).toBe(75);
    expect(measureAbsence([HALF.date, FULL.date], [HALF, FULL], POLICY).markedRate).toBe(75);
  });

  it('a row the day-state path weighed below a whole day is a half day', () => {
    expect(countedStatus({ status: 'present', dayWeight: 0.5 })).toBe('half_day');
    expect(countedStatus({ status: 'present', dayWeight: 1 })).toBe('present');
  });

  it('a row saved before the flag is read from its classroom marks: half only when no class saw a whole day', () => {
    const rows = [{ date: 'a', studentId: 's', status: 'present' }, { date: 'b', studentId: 's', status: 'present' }, { date: 'c', studentId: 's', status: 'absent' }]
      .map((r) => ({ ...r, derivedFrom: 'section_attendance' }));
    const marks = [
      { date: 'a', studentId: 's', status: 'half_day' }, { date: 'a', studentId: 's', status: 'absent' },
      { date: 'b', studentId: 's', status: 'half_day' }, { date: 'b', studentId: 's', status: 'present' },
      { date: 'c', studentId: 's', status: 'half_day' },
    ];
    expect(markHalfDays(rows, marks).map(countedStatus)).toEqual(['half_day', 'present', 'absent']);
  });
});

describe('student summary, which promotion reads', () => {
  function build(day: Array<Record<string, unknown>>, classroom: Array<Record<string, unknown>>) {
    const own = (r: Record<string, unknown>) => ({ tenantId: 't', studentId: 's1', schoolId: 'school-1', ...r });
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn(async (_c: unknown, index: string, _pk: string, prefix: string) => ({
        items: index === 'GSI2' && prefix === 'SCH_ATTEND#' ? day.map(own) : index === 'GSI2' && prefix === 'SEC_ATTEND#' ? classroom.map(own) : [],
        hasMore: false,
      })),
    };
    const scope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), checkStudentInScope: jest.fn().mockResolvedValue(true) };
    return new AttendanceService(ddb as never, {} as never, {} as never, scope as never);
  }
  const rate = async (svc: AttendanceService) =>
    (await svc.getStudentAttendanceSummary('s1', 'school-1', 'y1', '2026-04-14', '2027-03-31', ctx, 'A')).attendanceRate;

  it.each([
    ['a derived day whose only class mark is half day', [{ date: '2026-05-01', status: 'present', derivedFrom: 'section_attendance' }], [{ date: '2026-05-01', status: 'half_day' }], 50],
    ['a classroom-only half day', [], [{ date: '2026-05-01', status: 'half_day' }], 50],
    ['an old direct half-day row', [{ date: '2026-05-01', status: 'half_day' }], [], 50],
    ['a direct present row, whatever a class says', [{ date: '2026-05-01', status: 'present' }], [{ date: '2026-05-01', status: 'half_day' }], 100],
  ])('%s', async (_n, day, classroom, expected) => {
    expect(await rate(build(day, classroom))).toBe(expected);
  });
});

describe('derivation records the half day', () => {
  it.each(['daily_presence', 'per_section_granular'])('%s', async (mode) => {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({ items: [{ studentId: 's', status: 'half_day', academicYearId: 'y' }] }),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn(), updateItem: jest.fn(), getTableName: () => 'tbl',
    };
    const resolver = { resolveEffectivePolicy: jest.fn().mockResolvedValue({ effectiveMode: mode, countingPolicy: POLICY }) };
    await new SchoolAttendancDerivationService(ddb as never, resolver as never)
      .deriveSchoolAttendance('t', 's', 'sch', '2026-05-01', 'j', 'u');
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ status: 'present', halfDay: true });
  });
});
