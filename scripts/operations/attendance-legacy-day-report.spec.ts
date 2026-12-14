import { classifyAll, classifyDay, inScope, needsDecision, parseArgs, renderReport } from './attendance-legacy-day-report';

const day = (over: Record<string, string> = {}) => ({ studentId: 's1', schoolId: 'sch', date: '2027-01-04', academicYearId: 'y', status: 'present', derivedFrom: 'section_attendance', ...over });
const sec = (sectionId: string, status: string, over: Record<string, string> = {}) => ({ studentId: 's1', schoolId: 'sch', date: '2027-01-04', academicYearId: 'y', sectionId, status, ...over });

describe('classifyDay (ATT-S1.04, #1660)', () => {
  it('a derived day that matches its sections is DERIVED_OK', () => {
    expect(classifyDay(day(), [sec('a', 'present')])).toEqual({ bucket: 'DERIVED_OK', flags: [] });
    expect(classifyDay(day({ status: 'absent' }), [sec('a', 'present'), sec('b', 'absent')]).bucket).toBe('DERIVED_OK');
  });

  it('a derived day no policy could produce is DERIVED_INCONSISTENT', () => {
    expect(classifyDay(day(), []).bucket).toBe('DERIVED_INCONSISTENT');
    expect(classifyDay(day(), [sec('a', 'absent')]).bucket).toBe('DERIVED_INCONSISTENT');
    expect(classifyDay(day({ status: 'absent' }), [sec('a', 'late')]).bucket).toBe('DERIVED_INCONSISTENT');
  });

  it('direct rows split on whether section rows exist; an untagged row counts as direct', () => {
    expect(classifyDay(day({ derivedFrom: 'direct' }), []).bucket).toBe('DIRECT_ONLY');
    const untagged = { ...day(), derivedFrom: undefined };
    expect(classifyDay(untagged, [sec('a', 'absent')]).bucket).toBe('DIRECT_WITH_SECTIONS');
  });

  it('a direct day a leader resolved is RESOLVED and needs no decision', () => {
    expect(classifyDay({ ...day({ derivedFrom: 'direct' }), resolution: { decision: 'keep_direct' } }, [sec('a', 'absent')]).bucket).toBe('RESOLVED');
    expect(needsDecision(classifyAll([{ ...day({ derivedFrom: 'direct' }), resolution: { decision: 'keep_direct' } }], [sec('a', 'present')]))).toBe(false);
  });

  it('section rows with no day row are SECTIONS_NO_DAY', () => {
    expect(classifyDay(undefined, [sec('a', 'present')]).bucket).toBe('SECTIONS_NO_DAY');
  });

  it('flags two attending sections and a missing year', () => {
    expect(classifyDay(day(), [sec('a', 'present'), sec('b', 'late')]).flags).toEqual(['MULTI_ATTENDING']);
    expect(classifyDay(day(), [sec('a', 'present'), sec('a', 'present')]).flags).toEqual([]);
    expect(classifyDay(day({ academicYearId: '' }), [sec('a', 'present')]).flags).toEqual(['EMPTY_YEAR']);
  });
});

describe('classifyAll', () => {
  it('groups by school, date and student, and the order of rows does not change the counts', () => {
    const days = [day(), day({ studentId: 's2', derivedFrom: 'direct' }), day({ date: '2027-01-05' })];
    const sections = [sec('a', 'present'), sec('a', 'present', { studentId: 's3' })];
    const r = classifyAll(days, sections);
    expect(r.studentDays).toBe(4);
    expect(r.buckets).toEqual({ DERIVED_OK: 1, DERIVED_INCONSISTENT: 1, DIRECT_ONLY: 1, DIRECT_WITH_SECTIONS: 0, SECTIONS_NO_DAY: 1, RESOLVED: 0 });
    expect(classifyAll([...days].reverse(), [...sections].reverse())).toEqual(r);
    expect(needsDecision(r)).toBe(true);
  });

  it('a clean tenant needs no decision, and the report holds no ids', () => {
    const r = classifyAll([day()], [sec('a', 'present')]);
    expect(needsDecision(r)).toBe(false);
    const text = renderReport(classifyAll([day({ studentId: 'student-uuid-1', schoolId: 'school-uuid-1' })], []));
    expect(text).not.toMatch(/uuid/);
    expect(text.split('\n')).toHaveLength(9);
  });
});

describe('arguments', () => {
  it('needs table, region and tenant, and checks dates', () => {
    expect(() => parseArgs(['--table', 't', '--region', 'r'])).toThrow('--tenant');
    expect(() => parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x', '--from', '2027-1-1'])).toThrow('YYYY-MM-DD');
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x', '--school', 's'])).toEqual({ table: 't', region: 'r', tenant: 'x', school: 's', from: undefined, to: undefined });
  });

  it('scopes by school and inclusive dates', () => {
    const scope = { school: 'sch', from: '2027-01-04', to: '2027-01-04' };
    expect(inScope(day(), scope)).toBe(true);
    expect(inScope(day({ date: '2027-01-05' }), scope)).toBe(false);
    expect(inScope(day({ schoolId: 'other' }), scope)).toBe(false);
  });
});
