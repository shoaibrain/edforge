import {
  applySectionMutation, dayStateMatchesMarks, emptyDayState, legacyBucket, projectSchoolDay, requirePolicy,
  type DayState, type SectionMutation,
} from './day-state';

const KEY = { schoolId: 'school', studentId: 'stu', date: '2026-12-13', academicYearId: 'y1' };
const set = (sectionId: string, status: string, at: string, extra: Partial<SectionMutation> = {}): SectionMutation =>
  ({ kind: 'set', sectionId, status, at, ...extra } as SectionMutation);

function run(state: DayState, ...ms: SectionMutation[]): DayState {
  for (const m of ms) {
    const out = applySectionMutation(state, m);
    if (!out.ok) throw new Error(`refused ${JSON.stringify(out)}`);
    state = out.state;
  }
  return state;
}
const daily = () => emptyDayState(KEY, 'daily_presence');

describe('day state: one owner per student per day (ATT-S1.01, #1657)', () => {
  it('the first attending section owns the day; later classes record any mark without taking it (#1659)', () => {
    const s = run(daily(), set('math', 'present', '08:00'));
    expect(s.ownerSectionId).toBe('math');
    for (const status of ['present', 'remote', 'half_day', 'early_departure', 'absent']) {
      const out = applySectionMutation(s, set('sci', status, '09:00'));
      expect(out.state.sections.sci.status).toBe(status);
      expect(out.state.ownerSectionId).toBe('math');
      expect(out.state.schoolDay?.status).toBe('present');
    }
  });

  it('the owning class\'s half day makes the school day a half day', () => {
    expect(run(daily(), set('math', 'half_day', '08:00')).schoolDay).toMatchObject({ status: 'present', halfDay: true });
    expect(run(daily(), set('math', 'present', '08:00')).schoolDay).not.toHaveProperty('halfDay');
  });

  it('two attending candidates have exactly one deterministic owner', () => {
    const first = run(daily(), set('zeta', 'present', '08:00'), set('alpha', 'late', '08:00'));
    expect(first.ownerSectionId).toBe('zeta');
    const skewed = run(daily(), set('alpha', 'late', '08:00'), set('zeta', 'late', '07:00'));
    expect(skewed.ownerSectionId).toBe('alpha');
    const tie = { a: { status: 'late', attendingSince: '08:00', version: 1 }, b: { status: 'present', attendingSince: '08:00', version: 1 } };
    expect(projectSchoolDay({ policy: 'daily_presence', sections: { b: tie.b, a: tie.a } }).ownerSectionId).toBe('a');
    expect(projectSchoolDay({ policy: 'daily_presence', sections: { b: { ...tie.b, attendingSince: '07:00' }, a: tie.a } }).ownerSectionId).toBe('b');
  });

  it('a non-owner Late never changes the owner status, reason, environment or weight', () => {
    const s = run(daily(), set('math', 'half_day', '08:00', { reason: 'medical', environment: 'in_person' } as never));
    const before = s.schoolDay;
    const after = run(s, set('sci', 'late', '10:00'), set('art', 'tardy', '11:00'));
    expect(after.ownerSectionId).toBe('math');
    expect(after.schoolDay).toEqual(before);
    expect(after.schoolDay).toMatchObject({ status: 'present', weight: 0.5, ownerStatus: 'half_day', reason: 'medical', environment: 'in_person' });
    expect(Object.keys(after.sections)).toEqual(['math', 'sci', 'art']);
  });

  it('owner transfer from half day to a Late section changes the day to a full Late day and keeps every section event', () => {
    const s = run(daily(), set('math', 'half_day', '08:00'), set('sci', 'late', '10:00'));
    expect(s.schoolDay).toMatchObject({ weight: 0.5 });
    const cleared = run(s, { kind: 'clear', sectionId: 'math' });
    expect(cleared.ownerSectionId).toBe('sci');
    expect(cleared.schoolDay).toMatchObject({ status: 'present', ownerStatus: 'late', weight: 1 });
    const absent = run(s, set('math', 'absent', '12:00'));
    expect(absent.ownerSectionId).toBe('sci');
    expect(absent.sections.math.status).toBe('absent');
  });

  it('Late to Excused and Excused to Late on a non-owner leave the owner alone', () => {
    const s = run(daily(), set('math', 'present', '08:00'), set('sci', 'late', '10:00'));
    const excused = run(s, set('sci', 'excused', '10:30', { reason: 'medical' } as never));
    expect(excused.ownerSectionId).toBe('math');
    expect(excused.sections.sci).toMatchObject({ status: 'excused', reason: 'medical' });
    expect(excused.sections.sci.attendingSince).toBeUndefined();
    const late = run(excused, set('sci', 'late', '11:00'));
    expect(late.ownerSectionId).toBe('math');
    expect(late.sections.sci.attendingSince).toBe('11:00');
  });

  it('attending-to-attending keeps attendingSince; leaving and coming back starts a new one', () => {
    let s = run(daily(), set('math', 'present', '08:00'), set('math', 'late', '08:30'));
    expect(s.sections.math.attendingSince).toBe('08:00');
    s = run(s, set('math', 'absent', '09:00'), set('math', 'present', '10:00'));
    expect(s.sections.math.attendingSince).toBe('10:00');
  });

  it('a no-op keeps both versions; a change advances the day and the section once', () => {
    const s = run(daily(), set('math', 'present', '08:00'));
    expect([s.version, s.sections.math.version]).toEqual([1, 1]);
    const same = applySectionMutation(s, set('math', 'present', '09:00'));
    expect(same).toEqual({ ok: true, state: s, changed: false });
    const changed = run(s, set('math', 'late', '09:00'));
    expect([changed.version, changed.sections.math.version]).toEqual([2, 2]);
    expect(applySectionMutation(s, { kind: 'clear', sectionId: 'none' })).toMatchObject({ changed: false });
  });

  it('with no owner: excused only when nothing is plainly absent; an absence with a reason still counts absent', () => {
    expect(run(daily(), set('math', 'excused', '08:00')).schoolDay).toEqual({ status: 'excused', weight: 0 });
    expect(run(daily(), set('math', 'absent', '08:00', { reason: 'medical' } as never), set('sci', 'excused', '09:00')).schoolDay)
      .toEqual({ status: 'absent', weight: 0 });
    expect(run(daily(), set('m', 'present', '08:00'), { kind: 'clear', sectionId: 'm' }).schoolDay).toBeUndefined();
  });

  it('weights follow #1655: early departure 1, half day 0.5, late 1', () => {
    expect(run(daily(), set('m', 'early_departure', '08:00')).schoolDay?.weight).toBe(1);
    expect(run(daily(), set('m', 'half_day', '08:00')).schoolDay?.weight).toBe(0.5);
    expect(run(daily(), set('m', 'tardy', '08:00')).schoolDay?.weight).toBe(1);
  });

  it('granular keeps threshold aggregation and has no owner', () => {
    const g = emptyDayState(KEY, 'per_section_granular');
    const s = run(g, set('a', 'present', '08:00'), set('b', 'present', '09:00'), set('c', 'absent', '10:00'));
    expect(s.ownerSectionId).toBeUndefined();
    expect(s.schoolDay).toEqual({ status: 'present', weight: 1 });
    expect(projectSchoolDay({ policy: 'per_section_granular', sections: { ...s.sections, d: { status: 'absent', version: 1 }, e: { status: 'absent', version: 1 } } }).schoolDay?.status).toBe('absent');
  });

  it('an unresolved policy refuses instead of falling back to granular', () => {
    expect(() => requirePolicy(undefined)).toThrow(expect.objectContaining({ code: 'ATTENDANCE_POLICY_UNAVAILABLE' }));
    expect(() => emptyDayState(KEY, 'unknown' as never)).toThrow();
  });

  it('classifies pre-cutover history without inventing an owner', () => {
    expect(legacyBucket({ sectionStatuses: [], schoolDay: { status: 'present' } })).toBe('direct_only');
    expect(legacyBucket({ sectionStatuses: [{ sectionId: 'a', status: 'present' }, { sectionId: 'b', status: 'present' }] })).toBe('multi_attending');
    expect(legacyBucket({ sectionStatuses: [{ sectionId: 'a', status: 'present' }], schoolDay: { status: 'absent', derivedFrom: 'section_attendance' } })).toBe('inconsistent_derived');
    expect(legacyBucket({ sectionStatuses: [{ sectionId: 'a', status: 'present' }], schoolDay: { status: 'present', derivedFrom: 'section_attendance' } })).toBeUndefined();
  });
});

describe('seedDayState (ATT-S1.03, #1659)', () => {
  const key = { schoolId: 's', studentId: 'st', date: '2027-01-05' };
  it('keeps every mark, owner is the earliest attending one, version 0', () => {
    const { seedDayState } = jest.requireActual('./day-state') as typeof import('./day-state');
    const state = seedDayState(key, 'daily_presence', [
      { sectionId: 'b', status: 'present', createdAt: '2027-01-05T09:00:00Z', version: 2 },
      { sectionId: 'a', status: 'late', createdAt: '2027-01-05T08:00:00Z', version: 1 },
      { sectionId: 'c', status: 'absent', createdAt: '2027-01-05T07:00:00Z' },
    ]);
    expect(state.version).toBe(0);
    expect(state.ownerSectionId).toBe('a');
    expect(state.sections).toEqual({
      b: { status: 'present', attendingSince: '2027-01-05T09:00:00Z', version: 2 },
      a: { status: 'late', attendingSince: '2027-01-05T08:00:00Z', version: 1 },
      c: { status: 'absent', version: 0 },
    });
    expect(state.schoolDay?.status).toBe('present');
  });
  it('no marks is the empty state', () => {
    const { seedDayState, emptyDayState } = jest.requireActual('./day-state') as typeof import('./day-state');
    expect(seedDayState(key, 'per_section_granular', [])).toEqual(emptyDayState(key, 'per_section_granular'));
  });
});

describe('dayStateMatchesMarks (#1661)', () => {
  const sections = { a: { status: 'present', version: 1 }, b: { status: 'absent', reason: 'sick', version: 2 } };
  it('matches the same marks, with reasons compared trimmed', () => {
    expect(dayStateMatchesMarks({ sections }, [{ sectionId: 'a', status: 'present' }, { sectionId: 'b', status: 'absent', reason: ' sick ' }])).toBe(true);
  });
  it('a changed status or reason, a missing or an extra mark is stale', () => {
    expect(dayStateMatchesMarks({ sections }, [{ sectionId: 'a', status: 'late' }, { sectionId: 'b', status: 'absent', reason: 'sick' }])).toBe(false);
    expect(dayStateMatchesMarks({ sections }, [{ sectionId: 'a', status: 'present' }, { sectionId: 'b', status: 'absent' }])).toBe(false);
    expect(dayStateMatchesMarks({ sections }, [{ sectionId: 'a', status: 'present' }])).toBe(false);
    expect(dayStateMatchesMarks({ sections: {} }, [{ sectionId: 'a', status: 'present' }])).toBe(false);
    expect(dayStateMatchesMarks({ sections: {} }, [])).toBe(true);
  });
});
