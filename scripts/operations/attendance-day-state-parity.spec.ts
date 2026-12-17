import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  addCounts, assertTenant, classify, diagnosisKey, emptyCounts, groupDays, inSchool, loadCheckpoint, monthsBetween, parityPassed, parseArgs, render,
  type Mark, type SchoolDayRow, type StoredDayState,
} from './attendance-day-state-parity';

const D = '2026-11-03';
const mark = (sectionId: string, status: string, extra: Partial<Mark> = {}): Mark =>
  ({ studentId: 's1', schoolId: 'sch', sectionId, date: D, status, createdAt: `2026-11-03T0${sectionId.length}:00:00Z`, version: 1, ...extra });
const school = (status: string, extra: Partial<SchoolDayRow> = {}): SchoolDayRow =>
  ({ studentId: 's1', schoolId: 'sch', date: D, status, derivedFrom: 'section_attendance', ...extra });
const dayState = (sections: Record<string, { status: string; reason?: string }>, schoolDay = 'present'): StoredDayState => ({
  entityKey: `ATTEND_DAY#${D}#s1`, schoolId: 'sch', studentId: 's1', date: D, policy: 'daily_presence', version: 3,
  sections: Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, { ...v, version: 1 }])),
  schoolDay: { status: schoolDay as 'present', weight: 1 },
});

describe('attendance day-state parity (#1661)', () => {
  it('a derived row that agrees with the marks matches, with or without a day-state', () => {
    expect(classify({ marks: [mark('a', 'present')], school: school('present') }, 'daily_presence')).toMatchObject({ bucket: 'MATCH', hasDayState: false });
    expect(classify({ marks: [mark('a', 'present')], day: dayState({ a: { status: 'present' } }), school: school('present') }, 'daily_presence'))
      .toMatchObject({ bucket: 'MATCH', hasDayState: true });
  });

  it('a day-state that no longer describes the marks is stale and offered for repair', () => {
    const day = dayState({ a: { status: 'present' } });
    expect(classify({ marks: [mark('a', 'absent')], day, school: school('absent') }, 'daily_presence')).toMatchObject({ bucket: 'DAY_STATE_STALE', stale: day });
    expect(classify({ marks: [], day, school: undefined }, 'daily_presence').bucket).toBe('DAY_STATE_STALE');
    expect(classify({ marks: [mark('a', 'present'), mark('bb', 'late')], day, school: school('present') }, 'daily_presence').bucket).toBe('DAY_STATE_STALE');
  });

  it('a reason that differs only in spaces is not stale', () => {
    expect(classify({ marks: [mark('a', 'absent', { reason: ' sick ' })], day: dayState({ a: { status: 'absent', reason: 'sick' } }, 'absent'), school: school('absent') }, 'daily_presence').bucket)
      .toBe('MATCH');
  });

  it('a derived row that disagrees with the projection of the marks under either policy is drift', () => {
    expect(classify({ marks: [mark('a', 'absent')], school: school('present') }, 'daily_presence').bucket).toBe('DRIFT');
    expect(classify({ marks: [mark('a', 'absent'), mark('bb', 'absent')], school: school('present') }, 'per_section_granular').bucket).toBe('DRIFT');
  });

  it('drift both policies project the same way is re-derived in read repair; anything else is not', () => {
    const row = (status: string) => school(status, { entityKey: `SCH_ATTEND#${D}#s1`, version: 2 });
    // the earlier derivation copied a mark's own status, or kept an absence while another class had the student present
    expect(classify({ marks: [mark('a', 'late')], school: row('late') }, 'daily_presence'))
      .toMatchObject({ bucket: 'DRIFT', rederive: { entityKey: `SCH_ATTEND#${D}#s1`, version: 2, from: 'late', status: 'present' } });
    expect(classify({ marks: [mark('a', 'absent'), mark('bb', 'present')], school: row('absent') }, 'daily_presence'))
      .toMatchObject({ bucket: 'DRIFT', rederive: { from: 'absent', status: 'present' } });
    // policies disagree: one of three attended
    expect(classify({ marks: [mark('a', 'present'), mark('bb', 'absent'), mark('ccc', 'absent')], school: row('excused') }, 'daily_presence').rederive).toBeUndefined();
    // a day-state owns the day: never re-derived here
    expect(classify({ marks: [mark('a', 'present')], day: dayState({ a: { status: 'present' } }), school: row('absent') }, 'daily_presence').rederive).toBeUndefined();
    // a row read without its key or version is never written
    expect(classify({ marks: [mark('a', 'late')], school: school('late') }, 'daily_presence').rederive).toBeUndefined();
    const c = emptyCounts(); c.rederived = 3;
    expect(render(addCounts(c, emptyCounts()))).toContain('drift-rows-rederived 3');
  });

  it('a row derived under the other policy is policy history, kept', () => {
    // one of three classes attended: present under daily_presence, absent under granular (50% threshold)
    const marks = [mark('a', 'present'), mark('bb', 'absent'), mark('ccc', 'absent')];
    expect(classify({ marks, school: school('present') }, 'per_section_granular').bucket).toBe('POLICY_HISTORY');
    expect(classify({ marks, school: school('absent') }, 'daily_presence').bucket).toBe('POLICY_HISTORY');
    expect(classify({ marks, school: school('absent') }, 'per_section_granular').bucket).toBe('MATCH');
    // with a day-state the row is the writer's own projection, so a mismatch stays drift
    const day = dayState({ a: { status: 'present' }, bb: { status: 'absent' }, ccc: { status: 'absent' } });
    expect(classify({ marks, day, school: school('absent') }, 'daily_presence').bucket).toBe('DRIFT');
    const c = emptyCounts(); c.buckets.POLICY_HISTORY = 4;
    expect(parityPassed(c)).toBe(true);
  });

  it('--diagnose counts drift by shape, never by id', () => {
    const c = classify({ marks: [mark('a', 'absent', { updatedAt: '2026-11-03T09:00:00Z' })], school: school('present', { derivedAt: '2026-11-03T08:00:00Z' }) }, 'daily_presence');
    const key = diagnosisKey(c, c.hasDayState, 1, '2026-11');
    expect(key).toBe('DRIFT stored=present projected=absent marks=1 day-state=no row-older-than-marks=yes school=#1 month=2026-11 repairable=no');
    expect(diagnosisKey(classify({ marks: [mark('a', 'present')], school: school('present') }, 'daily_presence'), false, 1, '2026-11')).toBeUndefined();
    const a = emptyCounts(); a.diagnosis[key!] = 2;
    const b = emptyCounts(); b.diagnosis[key!] = 1;
    expect(render(addCounts(a, b))).toContain(`diagnose ${key}: 3`);
    expect(parseArgs(['--region', 'r', '--tenant', 't', '--policy', 'daily_presence', '--diagnose']).diagnose).toBe(true);
  });

  it('legacy history lands in its own kept buckets', () => {
    expect(classify({ marks: [], school: school('present', { derivedFrom: 'direct' }) }, 'daily_presence').bucket).toBe('DIRECT_ONLY');
    expect(classify({ marks: [mark('a', 'absent')], school: school('present', { derivedFrom: 'direct' }) }, 'daily_presence').bucket).toBe('DIRECT_WITH_SECTIONS');
    expect(classify({ marks: [mark('a', 'absent')], school: school('present', { derivedFrom: 'direct', resolution: { decision: 'keep_direct' } }) }, 'daily_presence').bucket).toBe('RESOLVED');
    expect(classify({ marks: [mark('a', 'absent')] }, 'daily_presence').bucket).toBe('SECTIONS_NO_DAY');
    expect(classify({ marks: [], school: school('present') }, 'daily_presence').bucket).toBe('ORPHAN_DERIVED');
  });

  it('two attending classes are counted as multi-attending and still match', () => {
    expect(classify({ marks: [mark('a', 'present'), mark('bb', 'late')], school: school('present') }, 'daily_presence')).toMatchObject({ bucket: 'MATCH', multiAttending: true });
  });

  it('soft-deleted rows are ignored', () => {
    expect(classify({ marks: [mark('a', 'absent', { isActive: false })], school: school('present', { isActive: 'false' }) }, 'daily_presence').bucket).toBe('MATCH');
  });

  it('groups rows by student and date and scopes by school', () => {
    const days = groupDays([mark('a', 'present'), mark('a', 'absent', { studentId: 's2' })], [dayState({ a: { status: 'present' } })], [school('present')]);
    expect(days).toHaveLength(2);
    expect(days.find((d) => d.marks[0].studentId === 's1')).toMatchObject({ day: { studentId: 's1' }, school: { studentId: 's1' } });
    expect(inSchool(days[0], 'other')).toBe(false);
    expect(inSchool(days[0], 'sch')).toBe(true);
  });

  it('parity passes only with zero drift and zero stale day-states; counts add up', () => {
    const a = emptyCounts(); a.studentDays = 3; a.buckets.MATCH = 2; a.buckets.DIRECT_ONLY = 1;
    expect(parityPassed(a)).toBe(true);
    const b = emptyCounts(); b.studentDays = 1; b.buckets.DAY_STATE_STALE = 1; b.repaired = 1;
    const sum = addCounts(a, b);
    expect(sum).toMatchObject({ studentDays: 4, repaired: 1, buckets: { MATCH: 2, DAY_STATE_STALE: 1 } });
    expect(parityPassed(sum)).toBe(false);
    expect(render(a)).toContain('parity PASSED');
    expect(render(a)).not.toMatch(/[0-9a-f]{8}-/);
  });

  it('lists months across a year end', () => {
    expect(monthsBetween('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });

  describe('arguments and guards', () => {
    const base = ['--region', 'r', '--tenant', 't', '--policy', 'daily_presence'];
    it('is a dry run by default', () => {
      expect(parseArgs(base)).toMatchObject({ apply: false, recordGate: false, table: 'edforge-academics-basic', maxWritesPerSec: 10 });
    });
    it('refuses an unknown policy, a write without --confirm, and repair with the gate in one run', () => {
      expect(() => parseArgs(['--region', 'r', '--tenant', 't'])).toThrow(/--policy/);
      expect(() => parseArgs([...base, '--apply'])).toThrow(/--confirm/);
      expect(() => parseArgs([...base, '--apply', '--record-gate', '--confirm', 'x'])).toThrow(/separate runs/);
    });
    it('records the gate only on a fresh full pass', () => {
      expect(() => parseArgs([...base, '--record-gate', '--confirm', 'x', '--school', 's'])).toThrow(/full pass/);
      expect(() => parseArgs([...base, '--record-gate', '--confirm', 'x', '--checkpoint', 'f'])).toThrow(/fresh/);
      expect(parseArgs([...base, '--record-gate', '--confirm', 'x']).recordGate).toBe(true);
    });
    it('writes only to the named, tagged tenant; production needs --production', () => {
      const args = { apply: true, recordGate: false, confirm: 'Scoggins', production: false };
      expect(() => assertTenant(undefined, args)).toThrow(/METADATA/);
      expect(() => assertTenant({ name: 'Scoggins' }, args)).toThrow(/tenantTag/);
      expect(() => assertTenant({ name: 'Other', tenantTag: 'internal' }, args)).toThrow(/--confirm/);
      expect(() => assertTenant({ name: 'Scoggins', tenantTag: 'production' }, args)).toThrow(/--production/);
      expect(() => assertTenant({ name: 'Scoggins', tenantTag: 'internal' }, args)).not.toThrow();
      expect(() => assertTenant({ name: 'x', tenantTag: 'production' }, { ...args, apply: false })).not.toThrow();
    });
    it('a checkpoint resumes its own tenant and is refused for another', () => {
      expect(loadCheckpoint(undefined, { tenant: 't', policy: 'daily_presence' }).done).toEqual({});
      const file = join(mkdtempSync(join(tmpdir(), 'parity-')), 'cp.json');
      writeFileSync(file, JSON.stringify({ tenant: 't', policy: 'daily_presence', done: { '2026-11': emptyCounts() } }));
      expect(Object.keys(loadCheckpoint(file, { tenant: 't', policy: 'daily_presence' }).done)).toEqual(['2026-11']);
      expect(() => loadCheckpoint(file, { tenant: 'u', policy: 'daily_presence' })).toThrow(/another tenant/);
    });
  });
});
