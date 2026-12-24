import { planSchoolDayResolution } from './school-day-resolution';

const SCHOOL = 'sch';
const direct = { schoolId: SCHOOL, status: 'absent', derivedFrom: 'direct', version: 3, recordedBy: 'old', updatedAt: '2026-11-01T00:00:00Z', note: 'phoned' } as any;
const sections = { ownerSectionId: 'sec-a', schoolDay: { status: 'present' as const, weight: 1 } };
const dto = (over = {}) => ({ schoolId: SCHOOL, resolution: 'use_sections' as const, expectedVersion: 3, ...over });
const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e: any) { return `${e.getStatus()}:${e.getResponse().code}`; } };

describe('school-level resolution of a direct day (#1660)', () => {
  it('use_sections takes the section projection and keeps the direct value on the row', () => {
    const plan = planSchoolDayResolution(direct, SCHOOL, dto({ reason: 'roll call is right' }), sections, 'leader', 'now');
    expect(plan.updateExpression).toContain('#status = :status');
    expect(plan.updateExpression).toContain('REMOVE legacyConflict, sectionDayStatus');
    expect(plan.condition).toBe('#version = :v');
    expect(plan.values).toMatchObject({ ':status': 'present', ':derived': 'section_attendance', ':owner': 'sec-a', ':v': 3, ':next': 4 });
    expect(plan.values[':resolution']).toEqual({
      decision: 'use_sections', reason: 'roll call is right', resolvedBy: 'leader', resolvedAt: 'now',
      replaced: { status: 'absent', recordedBy: 'old', updatedAt: '2026-11-01T00:00:00Z', note: 'phoned' },
    });
    expect(plan.before).toEqual({ status: 'absent', derivedFrom: 'direct', version: 3 });
  });

  it('use_sections stores whether the class day was a half day', () => {
    const half = { ...sections, schoolDay: { status: 'present' as const, weight: 0.5, halfDay: true } };
    expect(planSchoolDayResolution(direct, SCHOOL, dto(), half, 'leader', 'now').values[':half']).toBe(true);
    expect(planSchoolDayResolution(direct, SCHOOL, dto(), sections, 'leader', 'now').values[':half']).toBe(false);
  });

  it('keep_direct leaves the status and records the decision', () => {
    const plan = planSchoolDayResolution(direct, SCHOOL, dto({ resolution: 'keep_direct' }), sections, 'leader', 'now');
    expect(plan.updateExpression).not.toContain('#status');
    expect(plan.after).toEqual({ status: 'absent', resolution: 'keep_direct', version: 4 });
  });

  it('a row saved before versions is conditioned on having none', () => {
    const plan = planSchoolDayResolution({ ...direct, version: undefined }, SCHOOL, dto({ expectedVersion: 0 }), sections, 'l', 'now');
    expect(plan.condition).toBe('attribute_exists(entityKey) AND attribute_not_exists(#version)');
    expect(plan.values[':v']).toBeUndefined();
  });

  it('refuses what is not a direct day in conflict, a resolved day and a stale version', () => {
    expect(code(() => planSchoolDayResolution(null, SCHOOL, dto(), sections, 'l', 'now'))).toBe('404:SCHOOL_ATTENDANCE_NOT_FOUND');
    expect(code(() => planSchoolDayResolution({ ...direct, schoolId: 'other' }, SCHOOL, dto(), sections, 'l', 'now'))).toBe('404:SCHOOL_ATTENDANCE_NOT_FOUND');
    expect(code(() => planSchoolDayResolution({ ...direct, derivedFrom: 'section_attendance' }, SCHOOL, dto(), sections, 'l', 'now'))).toBe('409:ATTENDANCE_NOTHING_TO_RESOLVE');
    expect(code(() => planSchoolDayResolution(direct, SCHOOL, dto(), undefined, 'l', 'now'))).toBe('409:ATTENDANCE_NOTHING_TO_RESOLVE');
    expect(code(() => planSchoolDayResolution({ ...direct, resolution: { decision: 'keep_direct' } }, SCHOOL, dto(), sections, 'l', 'now'))).toBe('409:ATTENDANCE_ALREADY_RESOLVED');
    expect(code(() => planSchoolDayResolution(direct, SCHOOL, dto({ expectedVersion: 2 }), sections, 'l', 'now'))).toBe('409:ATTENDANCE_VERSION_CONFLICT');
  });
});
