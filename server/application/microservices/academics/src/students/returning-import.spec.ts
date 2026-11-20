/**
 * ACAD-6.B07 (#1263.2, ADR-08) — a returning student on import: which match
 * is a return, how the generic classifier and the register split treat it,
 * and the flag. Both imports are proven over DynamoDB Local
 * (returning-import.integration.spec.ts).
 */
import { classifyGenericRows, returningMatch } from './generic-import';
import { StudentsService } from './students.service';

const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
const row = (over: Record<string, unknown> = {}) => ({ firstName: 'Asha', lastName: 'Rai', birthDate: '2016-03-04', gender: 'F', gradeLevel: '5', ...over });
const rec = (studentId: string, status: string, over: Record<string, unknown> = {}) => ({ studentId, firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', status, guardians: [], ...over }) as any;

describe('returningMatch', () => {
  it('one match who left is a return; a current student is not; several with a leaver among them is ambiguous', () => {
    expect(returningMatch([{ student: rec('a', 'withdrawn') }])).toEqual({ studentId: 'a' });
    expect(returningMatch([{ student: rec('a', 'graduated') }])).toEqual({ studentId: 'a' });
    expect(returningMatch([{ student: rec('a', 'active') }])).toBeUndefined();
    expect(returningMatch([{ student: rec('a', 'withdrawn') }, { student: rec('b', 'active') }])).toBe('ambiguous');
    expect(returningMatch([])).toBeUndefined();
  });
});

describe('classifyGenericRows with the returning match', () => {
  it('a leaver is update with a year, a fix asking for one without; the grade is the file\'s', () => {
    const [withYear] = classifyGenericRows([row()], SCHOOL, [rec('a', 'withdrawn')], { returning: { yearChosen: true } });
    expect(withYear).toMatchObject({ outcome: 'update', studentId: 'a', reEnrollGrade: '5', reasons: [{ code: 'returning_student', studentIds: ['a'] }] });
    const [noYear] = classifyGenericRows([row()], SCHOOL, [rec('a', 'withdrawn')], { returning: { yearChosen: false } });
    expect(noYear).toMatchObject({ outcome: 'fix', reasons: [{ code: 'returning_needs_year' }] });
  });

  it('twins of a leaver and a current record are ambiguous; a current student stays skipped; without the option a leaver is skipped', () => {
    expect(classifyGenericRows([row()], SCHOOL, [rec('a', 'withdrawn'), rec('b', 'active')], { returning: { yearChosen: true } })[0]).toMatchObject({ outcome: 'fix', reasons: [{ code: 'ambiguous_match', studentIds: ['a', 'b'] }] });
    expect(classifyGenericRows([row()], SCHOOL, [rec('b', 'active')], { returning: { yearChosen: true } })[0]).toMatchObject({ outcome: 'skip', studentId: 'b' });
    expect(classifyGenericRows([row()], SCHOOL, [rec('a', 'withdrawn')])[0]).toMatchObject({ outcome: 'skip', studentId: 'a' });
  });

  it('a similar name of a leaver is not a return (only a high-confidence match is)', () => {
    expect(classifyGenericRows([row({ firstName: 'Ashaa' })], SCHOOL, [rec('a', 'withdrawn')], { returning: { yearChosen: true } })[0]).toMatchObject({ outcome: 'new', reasons: [{ code: 'possible_duplicate' }] });
  });
});

describe('register rows (iemisReturningRows)', () => {
  const env = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (env === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = env; });
  function build(roster: any[]) {
    const ddb: any = { queryGSI: jest.fn().mockResolvedValue({ items: roster, hasMore: false }), getItem: jest.fn().mockResolvedValue(undefined) };
    return new (StudentsService as any)(ddb, {}, {}, {}, {}, {}, {}, {}, {}) as any;
  }
  const t = (row: number, emisStudentId: string | null = null) => ({ row, emisStudentId, findings: [], dto: { firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', currentGradeLevel: '5', guardians: [] } });

  it('off: nothing moves', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadImportReturningMatch: 'off' } });
    const out = await build([rec('a', 'withdrawn')]).iemisReturningRows([t(1)], [], new Map(), SCHOOL, {}, { tenantId: 't' });
    expect(out).toMatchObject({ toImport: [{ row: 1 }], returning: [], findings: [] });
  });

  it('on: an EMIS match who left and a name match who left are returning; a current EMIS match stays a duplicate; an ambiguous row is held with a warning', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadImportReturningMatch: 'on' } });
    const svc = build([rec('emis-left', 'transferred', { firstName: 'Other' }), rec('emis-here', 'active', { firstName: 'Other2' }), rec('a', 'withdrawn')]);
    const dups = [{ row: 2, emisStudentId: '1', existingStudentId: 'emis-left' }, { row: 3, emisStudentId: '2', existingStudentId: 'emis-here' }];
    const byRow = new Map([[2, t(2, '1')], [3, t(3, '2')]]);
    const out = await svc.iemisReturningRows([t(1)], dups, byRow, SCHOOL, {}, { tenantId: 't' });
    expect(out.returning.map((r: any) => [r.row, r.existingStudentId])).toEqual([[2, 'emis-left'], [1, 'a']]);
    expect(out.duplicates).toEqual([dups[1]]);
    expect(out.toImport).toEqual([]);
    const twins = build([rec('a', 'withdrawn'), rec('b', 'active')]);
    const held = await twins.iemisReturningRows([t(4)], [], new Map(), SCHOOL, {}, { tenantId: 't' });
    expect(held).toMatchObject({ toImport: [], returning: [], findings: [{ row: 4, level: 'warn', field: 'match' }] });
  });
});
