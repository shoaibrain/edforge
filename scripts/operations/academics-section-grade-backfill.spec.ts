import { parseArgs, planGrades, summarize, updateFor } from './academics-section-grade-backfill';

const TODAY = '2026-12-14';
const sec = (id: string, courseId: string, extra = {}) => ({ entityKey: `SECTION#S#${id}`, schoolId: 'S', sectionId: id, courseId, ...extra });
const enr = (sectionId: string, g: string, extra = {}) => ({ schoolId: 'S', sectionId, currentGradeLevel: g, ...extra });
const courses = [
  { schoolId: 'S', courseId: 'PRE', gradeLevels: ['PG', 'NUR', 'LKG', 'UKG'] },
  { schoolId: 'S', courseId: 'MATH10', gradeLevels: ['10'] },
  { schoolId: 'S', courseId: 'SCI', gradeLevels: ['9', '10'] },
];

describe('planGrades (#1758)', () => {
  it('takes the most common current student grade that the course lists', () => {
    const plan = planGrades([sec('a', 'PRE')], courses, [enr('a', 'lkg'), enr('a', 'LKG'), enr('a', 'UKG'), enr('a', '5')], TODAY);
    expect(plan.set).toEqual([{ entityKey: 'SECTION#S#a', gradeLevel: 'LKG', source: 'students' }]);
  });

  it('ignores ended and dropped students', () => {
    const plan = planGrades([sec('a', 'SCI')], courses,
      [enr('a', '9', { isActive: false }), enr('a', '9', { endDate: '2026-12-01' }), enr('a', '10')], TODAY);
    expect(plan.set[0].gradeLevel).toBe('10');
  });

  it('uses a single-grade course when there are no students', () => {
    expect(planGrades([sec('b', 'MATH10')], courses, [], TODAY).set).toEqual([{ entityKey: 'SECTION#S#b', gradeLevel: '10', source: 'single-grade-course' }]);
  });

  it('leaves ties, unmatched multi-grade courses, set grades and courseless sections alone', () => {
    const plan = planGrades(
      [sec('t', 'SCI'), sec('n', 'SCI'), sec('d', 'SCI', { gradeLevel: '9' }), sec('x', 'GONE'), sec('z', 'SCI', { isActive: false })],
      courses, [enr('t', '9'), enr('t', '10')], TODAY);
    expect(plan.set).toEqual([]);
    expect(summarize(plan)).toMatchObject({ toSet: 0, tie: 1, 'no-match': 1, 'already-set': 1, 'no-course': 1 });
  });

  it('writes only while the grade is still unset', () => {
    const cmd = updateFor('T', 'tenant', { entityKey: 'SECTION#S#a', gradeLevel: 'LKG', source: 'students' });
    expect(cmd.input.ConditionExpression).toContain('attribute_not_exists(gradeLevel)');
  });

  it('needs one tenant', () => {
    expect(() => parseArgs(['--table', 't', '--region', 'r'])).toThrow(/--tenant/);
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x', '--apply'])).toMatchObject({ apply: true, list: false });
  });
});
