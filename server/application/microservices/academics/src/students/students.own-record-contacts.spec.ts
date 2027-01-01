/** A student reading their own record gets no guardian contacts; a guardian keeps them. */
import { createStudentDtoToEntity, forPortalReader, studentEntityToDto } from '../common/mappers/student.mapper';

const mother = {
  guardianId: 'g1', relationship: 'mother' as const, firstName: 'Sita', lastName: 'Rai', isPrimary: true,
  email: 'sita@example.test', phone: '+977 9800000001', alternatePhone: '+977 9800000002',
  employer: 'Mill', occupation: 'Clerk', contactId: 'c1', userId: 'mother-user', canPickup: true, hasPortalAccess: true,
};
const entity = {
  ...createStudentDtoToEntity({ schoolId: 'school-1', firstName: 'Asha', lastName: 'Rai' } as never),
  guardians: [mother],
  emergencyContacts: [{ name: 'Mum', relationship: 'mother', phone: '+977 9800000009', isPrimary: true }],
  portalUserId: 'student-user',
} as never;

const DETAILS = ['sita@example.test', '980000000', 'Mill', 'Clerk', 'c1'];
const read = (userId: string, role?: string, from: typeof entity = entity) => forPortalReader(studentEntityToDto(from), from, userId, role) as Record<string, any>;

describe('the student’s own record', () => {
  it.each([
    ['their own login', 'student-user', undefined, entity],
    ['a student role matched by email', 'other-user', 'Student', { ...(entity as object), portalUserId: undefined } as never],
  ])('%s gets names and relationships only', (_how, userId, role, from) => {
    const view = read(userId, role, from);
    expect(view.guardians).toEqual([expect.objectContaining({ firstName: 'Sita', lastName: 'Rai', relationship: 'mother' })]);
    expect(view).not.toHaveProperty('emergencyContacts');
    for (const detail of DETAILS) expect(JSON.stringify(view.guardians)).not.toContain(detail);
  });

  it('a guardian still gets the contacts, also on an account that holds the student role', () => {
    for (const role of ['Parent', 'Student']) {
      const view = read('mother-user', role);
      expect(view.guardians[0]).toMatchObject({ email: 'sita@example.test', phone: '+977 9800000001' });
      expect(view.emergencyContacts).toHaveLength(1);
    }
  });
});
