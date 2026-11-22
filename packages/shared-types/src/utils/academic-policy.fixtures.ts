/**
 * Shared fixtures for `academic-policy.ts` (ACAD-1.B12). The server specs run
 * every case; the tenant UI's policy, marks and attendance tests can import
 * the same table so both sides stay pinned to one behaviour.
 */
import type { AttendanceCountingPolicy } from '../schemas/common-policies';
import type { GradeScalePolicy, MarkState, AbsenceStanding } from './academic-policy';

/** The PABSON archetype's CEHRD scale, with the terminal-fail NG letter. */
export const NEB_POLICY: GradeScalePolicy = {
  minimumPassingGrade: 35,
  roundingRule: 'nearest',
  letterGrades: [
    { letter: 'A+', minPercentage: 90, maxPercentage: 100, gpaPoints: 4.0, isPassing: true },
    { letter: 'A', minPercentage: 80, maxPercentage: 89.99, gpaPoints: 3.6, isPassing: true },
    { letter: 'B+', minPercentage: 70, maxPercentage: 79.99, gpaPoints: 3.2, isPassing: true },
    { letter: 'B', minPercentage: 60, maxPercentage: 69.99, gpaPoints: 2.8, isPassing: true },
    { letter: 'C+', minPercentage: 50, maxPercentage: 59.99, gpaPoints: 2.4, isPassing: true },
    { letter: 'C', minPercentage: 40, maxPercentage: 49.99, gpaPoints: 2.0, isPassing: true },
    { letter: 'D+', minPercentage: 35, maxPercentage: 39.99, gpaPoints: 1.6, isPassing: true },
    { letter: 'D', minPercentage: 20, maxPercentage: 34.99, gpaPoints: 1.2, isPassing: false },
    { letter: 'E', minPercentage: 0, maxPercentage: 19.99, gpaPoints: 0.8, isPassing: false },
    { letter: 'NG', minPercentage: 0, maxPercentage: 0, gpaPoints: 0, isPassing: false, isTerminalFail: true },
  ],
};

/** An older policy with integer endpoints (B is 80–89, A is 90–100) and no passing flags. */
export const LEGACY_INTEGER_POLICY: GradeScalePolicy = {
  minimumPassingGrade: 60,
  letterGrades: [
    { letter: 'A', minPercentage: 90, maxPercentage: 100, gpaPoints: 4 },
    { letter: 'B', minPercentage: 80, maxPercentage: 89, gpaPoints: 3 },
    { letter: 'C', minPercentage: 70, maxPercentage: 79, gpaPoints: 2 },
    { letter: 'D', minPercentage: 60, maxPercentage: 69, gpaPoints: 1 },
    { letter: 'F', minPercentage: 0, maxPercentage: 59, gpaPoints: 0 },
  ],
};

export const LETTER_CASES: ReadonlyArray<{ policy: 'NEB' | 'LEGACY'; percent: number; rounding?: 'nearest' | 'up' | 'down'; letter: string | null; passes: boolean | null }> = [
  { policy: 'NEB', percent: 100, letter: 'A+', passes: true },
  { policy: 'NEB', percent: 89.995, letter: 'A+', passes: true },
  { policy: 'NEB', percent: 89.994, letter: 'A', passes: true },
  { policy: 'NEB', percent: 79.995, letter: 'A', passes: true },
  { policy: 'NEB', percent: 79.995, rounding: 'down', letter: 'B+', passes: true },
  { policy: 'NEB', percent: 79.991, rounding: 'up', letter: 'A', passes: true },
  { policy: 'NEB', percent: 35, letter: 'D+', passes: true },
  { policy: 'NEB', percent: 34.995, letter: 'D+', passes: true },
  { policy: 'NEB', percent: 34.99, letter: 'D', passes: false },
  { policy: 'NEB', percent: 0, letter: 'E', passes: false },
  { policy: 'NEB', percent: -1, letter: null, passes: null },
  { policy: 'NEB', percent: Number.NaN, letter: null, passes: null },
  { policy: 'LEGACY', percent: 89.5, letter: 'B', passes: true },
  { policy: 'LEGACY', percent: 105, letter: 'A', passes: true },
  { policy: 'LEGACY', percent: 59.5, letter: 'F', passes: false },
];

export const MARK_CASES: ReadonlyArray<{ entry: { earnedPoints?: number | null; isMissing?: boolean; isExcused?: boolean }; state: MarkState }> = [
  { entry: { earnedPoints: 7 }, state: 'scored' },
  { entry: { earnedPoints: 0 }, state: 'scored' },
  { entry: {}, state: 'blank' },
  { entry: { earnedPoints: null }, state: 'blank' },
  { entry: { isMissing: true }, state: 'missing' },
  { entry: { isMissing: true, isExcused: true }, state: 'excused' },
  { entry: { earnedPoints: 5, isExcused: true }, state: 'excused' },
];

export const PRE_PRIMARY_CASES: ReadonlyArray<{ gradeLevels: string[]; prePrimary: boolean }> = [
  { gradeLevels: ['PG', 'NUR'], prePrimary: true },
  { gradeLevels: [' lkg ', 'UKG'], prePrimary: true },
  { gradeLevels: ['K'], prePrimary: true },
  { gradeLevels: ['KG', '1'], prePrimary: false },
  { gradeLevels: ['ECD', 'PPC'], prePrimary: true },
  { gradeLevels: [], prePrimary: false },
  { gradeLevels: ['Nursery'], prePrimary: false },
];

export const PRESENT_FOR_RATE: Partial<AttendanceCountingPolicy> = { excusedTreatment: 'present_for_rate' };

export const ATTENDANCE_DAY_CASES: ReadonlyArray<{
  name: string;
  policy?: Partial<AttendanceCountingPolicy>;
  records: Array<{ studentId: string; status: string }>;
  marked: number; attended: number; absent: number; rate: number | null;
}> = [
  { name: 'nobody marked', records: [], marked: 0, attended: 0, absent: 0, rate: null },
  {
    name: 'tardy and remote attend, absent does not',
    records: [{ studentId: 'a', status: 'present' }, { studentId: 'b', status: 'tardy' }, { studentId: 'c', status: 'remote' }, { studentId: 'd', status: 'absent' }],
    marked: 4, attended: 3, absent: 1, rate: 75,
  },
  {
    name: 'a half day is half',
    records: [{ studentId: 'a', status: 'half_day' }, { studentId: 'b', status: 'present' }],
    marked: 2, attended: 1.5, absent: 0, rate: 75,
  },
  {
    name: 'excused reduces the rate by default',
    records: [{ studentId: 'a', status: 'excused' }, { studentId: 'b', status: 'present' }],
    marked: 2, attended: 1, absent: 1, rate: 50,
  },
  {
    name: 'excused counts present when the policy says so',
    policy: PRESENT_FOR_RATE,
    records: [{ studentId: 'a', status: 'excused' }, { studentId: 'b', status: 'present' }],
    marked: 2, attended: 2, absent: 0, rate: 100,
  },
  {
    name: 'one student in two classrooms counts once at the best status',
    records: [{ studentId: 'a', status: 'absent' }, { studentId: 'a', status: 'present' }, { studentId: 'b', status: 'absent' }],
    marked: 2, attended: 1, absent: 1, rate: 50,
  },
  {
    name: 'a partly marked classroom is judged on the marked students only',
    records: [{ studentId: 'a', status: 'present' }, { studentId: 'b', status: 'present' }, { studentId: 'c', status: 'absent' }],
    marked: 3, attended: 2, absent: 1, rate: 66.7,
  },
];

export const ABSENCE_CASES: ReadonlyArray<{ attendedDays: number; recordedDays: number; chronicThresholdPct?: number; standing: AbsenceStanding }> = [
  { attendedDays: 9, recordedDays: 9, standing: 'too_new' },
  { attendedDays: 9, recordedDays: 10, standing: 'chronic' },
  { attendedDays: 91, recordedDays: 100, standing: 'ok' },
  { attendedDays: 90, recordedDays: 100, standing: 'chronic' },
  { attendedDays: 85, recordedDays: 100, chronicThresholdPct: 20, standing: 'ok' },
  { attendedDays: 80, recordedDays: 100, chronicThresholdPct: 20, standing: 'chronic' },
  { attendedDays: 89.5, recordedDays: 100, standing: 'chronic' },
];
