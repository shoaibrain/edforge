import { familyRecipients, guardianRecipients, studentIsCurrent } from './family-recipients';

const SCHOOL = 'school-a';
const kid = (over: Record<string, unknown> = {}) => ({
  studentId: 'st-1', status: 'active', primarySchoolId: SCHOOL, guardians: [{ userId: 'u1' }, { userId: 'u2' }], ...over,
});

describe('familyRecipients', () => {
  it('reaches each linked guardian once and, when asked, the student with a portal login', () => {
    expect(familyRecipients([kid({ portalUserId: 'p1' }), kid({ studentId: 'st-2', guardians: [{ userId: 'u1' }, {}] })], { includeStudent: true, schoolId: SCHOOL }))
      .toEqual(['guardian:u1', 'guardian:u2', 'student:st-1']);
    expect(familyRecipients([kid({ portalUserId: 'p1' })])).toEqual(['guardian:u1', 'guardian:u2']);
  });

  it('leaves out a guardian with a contact restriction', () => {
    expect(guardianRecipients(kid({ guardians: [{ userId: 'u1', contactRestricted: true }, { userId: 'u2' }] }))).toEqual(['guardian:u2']);
  });

  it('leaves out the whole family of a student who has left, was merged away or is at another school', () => {
    for (const status of ['withdrawn', 'graduated', 'transferred', 'inactive']) {
      expect(familyRecipients([kid({ status, portalUserId: 'p1' })], { includeStudent: true })).toEqual([]);
    }
    expect(guardianRecipients(kid({ mergedIntoStudentId: 'st-9' }))).toEqual([]);
    expect(guardianRecipients(kid({ primarySchoolId: 'school-b' }), SCHOOL)).toEqual([]);
  });

  it('keeps students who are still at the school, suspended or pending included', () => {
    expect(studentIsCurrent(kid({ status: 'suspended' }), SCHOOL)).toBe(true);
    expect(studentIsCurrent(kid({ status: 'pending' }), SCHOOL)).toBe(true);
    expect(studentIsCurrent(kid({ primarySchoolId: undefined }), SCHOOL)).toBe(true);
  });
});
