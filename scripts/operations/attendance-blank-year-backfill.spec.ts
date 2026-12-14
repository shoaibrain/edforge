import { parseArgs, planBlankYears, renderCounts } from './attendance-blank-year-backfill';

const mark = (entityKey: string, over: Record<string, string> = {}) => ({ entityKey, studentId: 's1', schoolId: 'sch', sectionId: 'a', date: '2026-05-01', academicYearId: '', ...over });
const day = (entityKey: string, over: Record<string, string> = {}) => ({ entityKey, studentId: 's1', schoolId: 'sch', date: '2026-05-01', academicYearId: '', ...over });

describe('blank-year attendance rows (#1668)', () => {
  const sections = [{ schoolId: 'sch', sectionId: 'a', academicYearId: 'y1' }, { schoolId: 'sch', sectionId: 'b', academicYearId: 'y2' }, { schoolId: 'sch', sectionId: 'c' }];

  it("a mark takes its classroom's year; a classroom with no year leaves it ambiguous", () => {
    expect(planBlankYears([mark('m1'), mark('m2', { sectionId: 'c' }), mark('m3', { academicYearId: 'y9' })], [], sections)).toEqual([
      { entityKey: 'm1', academicYearId: 'y1', cls: 'SECTION_YEAR' },
      { entityKey: 'm2', cls: 'AMBIGUOUS' },
    ]);
  });

  it('a school-day row takes the year its marks agree on, never a guess', () => {
    expect(planBlankYears([mark('m1')], [day('d1')], sections).find((p) => p.entityKey === 'd1')).toEqual({ entityKey: 'd1', academicYearId: 'y1', cls: 'AGREED_SECTIONS' });
    const split = planBlankYears([mark('m1'), mark('m2', { sectionId: 'b', academicYearId: 'y2' })], [day('d1')], sections);
    expect(split.find((p) => p.entityKey === 'd1')).toEqual({ entityKey: 'd1', cls: 'AMBIGUOUS' });
    expect(planBlankYears([], [day('d1')], sections)).toEqual([{ entityKey: 'd1', cls: 'AMBIGUOUS' }]);
  });

  it('prints counts only, and is a dry run unless --apply', () => {
    const text = renderCounts(planBlankYears([mark('SEC_ATTEND#2026-05-01#a#student-uuid')], [], sections));
    expect(text).toBe('blank-year rows 1\nSECTION_YEAR 1\nAGREED_SECTIONS 0\nAMBIGUOUS 0');
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x'])).toMatchObject({ apply: false, list: false });
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x', '--apply'])).toMatchObject({ apply: true });
    expect(() => parseArgs(['--table', 't'])).toThrow('--region');
  });
});
