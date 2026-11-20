import { attendanceCountingPolicySchema } from '../../schemas/common-policies';
import {
  absenceStanding, attendanceDay, bandPasses, chronicDayWeight, isPrePrimaryCourse, letterBandFor, markState, passMark, roundPercent,
} from '../academic-policy';
import {
  ABSENCE_CASES, ATTENDANCE_DAY_CASES, LEGACY_INTEGER_POLICY, LETTER_CASES, MARK_CASES, NEB_POLICY, PRE_PRIMARY_CASES,
} from '../academic-policy.fixtures';

const policies = { NEB: NEB_POLICY, LEGACY: LEGACY_INTEGER_POLICY };

describe('academic policy maths (ACAD-1.B12 shared fixtures)', () => {
  it.each(LETTER_CASES)('$policy $percent ($rounding) → $letter', ({ policy, percent, rounding, letter, passes }) => {
    const scale = { ...policies[policy], ...(rounding && { roundingRule: rounding }) };
    const band = letterBandFor(percent, scale);
    expect(band?.letter ?? null).toBe(letter);
    expect(band ? bandPasses(band, passMark(scale)) : null).toBe(passes);
  });

  it('never matches a terminal-fail letter by percent', () => {
    expect(letterBandFor(0, NEB_POLICY)?.isTerminalFail).toBeUndefined();
  });

  it('rounds to two decimals by rule, without float noise', () => {
    expect(roundPercent(79.995)).toBe(80);
    expect(roundPercent(79.995, 'down')).toBe(79.99);
    expect(roundPercent(79.991, 'up')).toBe(80);
    expect(roundPercent(66.66666)).toBe(66.67);
  });

  it('falls back to the pass mark when a band has no passing flag', () => {
    expect(bandPasses({ letter: 'D', minPercentage: 60, maxPercentage: 69 }, 60)).toBe(true);
    expect(bandPasses({ letter: 'F', minPercentage: 0, maxPercentage: 59 }, 60)).toBe(false);
    expect(bandPasses({ letter: 'F', minPercentage: 0, maxPercentage: 59 }, null)).toBe(true);
  });

  it.each(MARK_CASES)('mark %j', ({ entry, state }) => {
    expect(markState(entry)).toBe(state);
  });

  it.each(PRE_PRIMARY_CASES)('pre-primary $gradeLevels → $prePrimary', ({ gradeLevels, prePrimary }) => {
    expect(isPrePrimaryCourse(gradeLevels)).toBe(prePrimary);
  });

  it.each(ATTENDANCE_DAY_CASES)('attendance day: $name', ({ policy, records, marked, attended, absent, rate }) => {
    expect(attendanceDay(records, attendanceCountingPolicySchema.parse(policy ?? {}))).toEqual({ marked, attended, absent, rate });
  });

  it.each(ABSENCE_CASES)('absence $attendedDays/$recordedDays at $chronicThresholdPct → $standing', ({ attendedDays, recordedDays, chronicThresholdPct, standing }) => {
    const policy = attendanceCountingPolicySchema.parse(chronicThresholdPct === undefined ? {} : { chronicThresholdPct });
    expect(absenceStanding(attendedDays, recordedDays, policy)).toBe(standing);
  });

  it('counts excused toward chronic absence unless the policy excludes it', () => {
    const presentForRate = attendanceCountingPolicySchema.parse({ excusedTreatment: 'present_for_rate' });
    expect(chronicDayWeight('excused', presentForRate)).toBe(0);
    expect(chronicDayWeight('excused', attendanceCountingPolicySchema.parse({ chronicCountsExcused: false }))).toBe(1);
    expect(chronicDayWeight('half_day')).toBe(0.5);
  });
});
