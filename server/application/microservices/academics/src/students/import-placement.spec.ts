/**
 * #1939 / #1958 — a generic import row places its student in every open
 * classroom of its grade and section in the chosen year, and carries a second
 * guardian with each guardian's relationship.
 */
import { genericImportResult, genericJobCounts, classifyGenericRows, classroomIndex, importRelationship } from './generic-import';
import { StudentsService } from './students.service';
import { SCHOOL } from '../../../../test/access-harness';

const row = (over: Record<string, unknown> = {}) => ({ firstName: 'Asha', lastName: 'Rai', birthDate: '2016-03-04', gender: 'F', gradeLevel: '3', guardianName: 'Sita Rai', guardianPhone: '9801234567', ...over });
const onRoster = (over: Record<string, unknown> = {}) => ({ studentId: 'here-1', firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', status: 'active', guardians: [], ...over }) as any;

const classrooms = classroomIndex([
  { sectionId: 'math-3a', gradeLevel: '3', sectionName: 'A' },
  { sectionId: 'nep-3a', gradeLevel: '3', sectionName: ' a ' },
  { sectionId: 'math-3b', gradeLevel: '3', sectionName: 'B' },
  { sectionId: 'math-4a', gradeLevel: '4', sectionName: 'A' },
  { sectionId: 'legacy', gradeLevel: undefined, sectionName: 'A' },
]);

describe('section placement on import', () => {
  it('a row with a section gets every open classroom of its grade with that name, compared without case or spaces', () => {
    const [out] = classifyGenericRows([row({ section: 'a' })], SCHOOL, [], { classrooms });
    expect(out.outcome).toBe('new');
    expect(out.sectionIds).toEqual(['math-3a', 'nep-3a']);
  });

  it('a classroom made in bulk has a section number and no name: a row places by the number, and a named classroom still places by its name', () => {
    const bulk = classroomIndex([
      { sectionId: 'g5-a', gradeLevel: '5', sectionNumber: 'A' },
      { sectionId: 'g5-b', gradeLevel: '5', sectionNumber: 'B' },
      { sectionId: 'g5-blue', gradeLevel: '5', sectionName: 'Blue', sectionNumber: 'C' },
    ]);
    expect(classifyGenericRows([row({ gradeLevel: '5', section: 'b' })], SCHOOL, [], { classrooms: bulk })[0].sectionIds).toEqual(['g5-b']);
    expect(classifyGenericRows([row({ gradeLevel: '5', section: 'Blue' })], SCHOOL, [], { classrooms: bulk })[0].sectionIds).toEqual(['g5-blue']);
    expect(classifyGenericRows([row({ gradeLevel: '5', section: 'C' })], SCHOOL, [], { classrooms: bulk })[0].sectionIds).toEqual(['g5-blue']);
  });

  it('a section with no classroom of the grade is a fix; without a chosen year it is a fix asking for one', () => {
    const [missing] = classifyGenericRows([row({ section: 'C' })], SCHOOL, [], { classrooms });
    expect([missing.outcome, missing.reasons[0].code, missing.reasons[0].field]).toEqual(['fix', 'section_not_found', 'section']);
    const [noYear] = classifyGenericRows([row({ sectionName: 'A' })], SCHOOL, []);
    expect([noYear.outcome, noYear.reasons[0].code]).toEqual(['fix', 'section_needs_year']);
  });

  it('a row without a section is classified as before, and one already on the roster is still skipped', () => {
    const [plain] = classifyGenericRows([row()], SCHOOL, [], { classrooms });
    expect([plain.outcome, plain.sectionIds]).toEqual(['new', undefined]);
    const [here] = classifyGenericRows([row({ section: 'Z' })], SCHOOL, [onRoster()]);
    expect([here.outcome, here.reasons[0].code]).toEqual(['skip', 'already_here']);
  });

  it('a row already on the roster keeps its section classrooms, so a rerun places it; an unknown section is noted on the skip', () => {
    const [here] = classifyGenericRows([row({ section: 'A' })], SCHOOL, [onRoster()], { classrooms });
    expect([here.outcome, here.studentId, here.sectionIds]).toEqual(['skip', 'here-1', ['math-3a', 'nep-3a']]);
    const [unknown] = classifyGenericRows([row({ section: 'Q' })], SCHOOL, [onRoster()], { classrooms });
    expect([unknown.outcome, unknown.sectionIds, unknown.reasons.map((x) => x.code)]).toEqual(['skip', undefined, ['already_here', 'section_not_found']]);
  });

  it('a returning student is re-enrolled with the section classrooms, or held when the section is unknown', () => {
    const leaver = onRoster({ status: 'withdrawn' });
    const [back] = classifyGenericRows([row({ section: 'B' })], SCHOOL, [leaver], { returning: { yearChosen: true }, classrooms });
    expect([back.outcome, back.sectionIds]).toEqual(['update', ['math-3b']]);
    const [held] = classifyGenericRows([row({ section: 'Q' })], SCHOOL, [leaver], { returning: { yearChosen: true }, classrooms });
    expect([held.outcome, held.reasons[0].code, held.studentId]).toEqual(['fix', 'section_not_found', 'here-1']);
  });

  it('the result counts placed students only when placement ran, and a refused classroom is a job warning', () => {
    const rows = classifyGenericRows([row({ section: 'A' })], SCHOOL, [], { classrooms });
    rows[0].studentId = 's1';
    rows[0].reasons.push({ code: 'section_enroll_failed', field: 'section', message: 'Joined 1 of 2 classrooms; refused: SECTION_AT_CAPACITY' });
    expect(genericImportResult(rows, false, 1, 1).placed).toBe(1);
    expect(genericImportResult(rows, false, 1)).not.toHaveProperty('placed');
    expect(genericJobCounts(genericImportResult(rows, false, 1, 1)).findings).toEqual([
      { row: 1, field: 'section', level: 'warn', message: 'Joined 1 of 2 classrooms; refused: SECTION_AT_CAPACITY' },
    ]);
  });
});

describe('guardians on import', () => {
  it('reads a second guardian and each relationship as a sheet writes it; the first is primary', () => {
    const [out] = classifyGenericRows([row({ guardianRelationship: 'Father', guardian2Name: 'Gita Rai', guardian2Phone: '9812345678', guardian2Relationship: 'mother' })], SCHOOL, []);
    expect(out.dto!.guardians).toEqual([
      expect.objectContaining({ firstName: 'Sita', lastName: 'Rai', relationship: 'father', phone: '9801234567', isPrimary: true }),
      expect.objectContaining({ firstName: 'Gita', lastName: 'Rai', relationship: 'mother', phone: '9812345678', isPrimary: false }),
    ]);
  });

  it('a guardian with no relationship is a guardian; an unknown one is a fix naming the column', () => {
    expect(classifyGenericRows([row()], SCHOOL, [])[0].dto!.guardians![0].relationship).toBe('guardian');
    const [out] = classifyGenericRows([row({ guardian2Name: 'Hari Rai', guardian2Relationship: 'neighbour' })], SCHOOL, []);
    expect([out.outcome, out.reasons[0].code, out.reasons[0].field]).toEqual(['fix', 'relationship_unknown', 'guardian2Relationship']);
  });

  it('either guardian phone can match a child already on the roster', () => {
    const roster = [onRoster({ firstName: 'Asa', guardians: [{ phone: '9812345678' }] })];
    const [out] = classifyGenericRows([row({ guardianPhone: '', guardian2Name: 'Gita Rai', guardian2Phone: '9812345678' })], SCHOOL, roster);
    expect(out.matches[0]?.student.studentId).toBe('here-1');
  });

  it('maps spaced and hyphenated relationships to the stored names', () => {
    expect(importRelationship('Local guardian')).toBe('local_guardian');
    expect(importRelationship('elder-sibling')).toBe('elder_sibling');
    expect(importRelationship('boss')).toBeUndefined();
  });
});

describe('StudentsService placeImportRow', () => {
  function build(enroll: jest.Mock) {
    const service = Object.create(StudentsService.prototype) as any;
    service.sectionEnrollmentService = { enrollStudent: enroll };
    return service;
  }
  const ctx = { tenantId: 't', userId: 'u' } as any;

  it('joins each classroom with the one-student enroll and counts the row placed', async () => {
    const enroll = jest.fn().mockResolvedValue({});
    const r = { row: 1, outcome: 'new', reasons: [], matches: [], studentId: 's1', sectionIds: ['a', 'b'] } as any;
    await expect(build(enroll).placeImportRow(r, SCHOOL, ctx)).resolves.toBe(true);
    expect(enroll.mock.calls).toEqual([['a', SCHOOL, 's1', ctx], ['b', SCHOOL, 's1', ctx]]);
    expect(r.reasons).toEqual([]);
  });

  it('keeps a refusal on the row by its code; all refused is not placed', async () => {
    const enroll = jest.fn().mockRejectedValue(Object.assign(new Error('full'), { response: { code: 'SECTION_AT_CAPACITY' } }));
    const r = { row: 1, outcome: 'new', reasons: [], matches: [], studentId: 's1', sectionIds: ['a', 'b'] } as any;
    await expect(build(enroll).placeImportRow(r, SCHOOL, ctx)).resolves.toBe(false);
    expect(r.reasons).toEqual([{ code: 'section_enroll_failed', field: 'section', message: 'Joined 0 of 2 classrooms; refused: SECTION_AT_CAPACITY' }]);
  });

  it('a classroom the student is already in counts as joined, so a rerun converges without a warning', async () => {
    const enroll = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { response: { code: 'SECTION_STUDENT_ALREADY_ENROLLED' } }))
      .mockResolvedValueOnce({});
    const r = { row: 1, outcome: 'skip', reasons: [], matches: [], studentId: 's1', sectionIds: ['a', 'b'] } as any;
    await expect(build(enroll).placeImportRow(r, SCHOOL, ctx)).resolves.toBe(true);
    expect(r.reasons).toEqual([]);
  });

  it('does nothing for a row without classrooms or without a written student', async () => {
    const enroll = jest.fn();
    await expect(build(enroll).placeImportRow({ sectionIds: ['a'] } as any, SCHOOL, ctx)).resolves.toBe(false);
    await expect(build(enroll).placeImportRow({ studentId: 's1' } as any, SCHOOL, ctx)).resolves.toBe(false);
    expect(enroll).not.toHaveBeenCalled();
  });
});

describe('POST /academics/students/import with a section column', () => {
  it('the synchronous path refuses it; placement runs as a background job', async () => {
    const { StudentsController } = await import('./students.controller');
    const service = { importStudents: jest.fn() };
    const ctrl = new (StudentsController as any)(service, {}, {}, {}, {}, {}, {}, {});
    ctrl.buildContext = () => ({ tenantId: 't', userId: 'u' });
    await expect(ctrl.importStudents({ students: [row({ section: 'A' })], schoolId: SCHOOL }, {}, { headers: {} }, { status: jest.fn() }))
      .rejects.toMatchObject({ response: { code: 'IMPORT_SECTION_NEEDS_BACKGROUND' } });
    expect(service.importStudents).not.toHaveBeenCalled();
    await ctrl.importStudents({ students: [row({ section: 'A' })], schoolId: SCHOOL, dryRun: true }, {}, { headers: {} }, { status: jest.fn() });
    expect(service.importStudents).toHaveBeenCalledTimes(1);
  });
});
