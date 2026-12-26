/**
 * CORE-11.B07 (POL-12) — a guardian marked `contactRestricted` keeps their
 * name and relationship, but a portal reader (another guardian, or the
 * student) does not see their email, phones or address. Staff and the
 * guardian themself still do.
 */
import { createStudentDtoToEntity, studentEntityToDto, studentResponseForPortal } from './student.mapper';
import { StudentsService } from '../../students/students.service';
import type { Student } from '../entities/student.entity';
import type { StudentResponseDto } from '@aibrains/shared-types';

const restricted = {
  guardianId: 'g-1', relationship: 'father' as const, firstName: 'Ram', lastName: 'Rai', email: 'ram@example.test', phone: '9800000001',
  phoneType: 'mobile' as const, alternatePhone: '9800000002', address: { street: '1 Lane', city: 'Kathmandu', country: 'NPL' } as never,
  isPrimary: false, hasPortalAccess: true, canPickup: false, userId: 'father-user', contactRestricted: true,
};
const other = {
  guardianId: 'g-2', relationship: 'mother' as const, firstName: 'Sita', lastName: 'Rai', email: 'sita@example.test', phone: '9800000003',
  isPrimary: true, hasPortalAccess: true, canPickup: true, userId: 'mother-user',
};
const student = {
  tenantId: 't1', studentId: '11111111-1111-4111-8111-111111111111', primarySchoolId: '22222222-2222-4222-8222-222222222222', firstName: 'Asha', lastName: 'Rai',
  dateOfBirth: '2015-01-01', gender: 'female', currentGradeLevel: '5', status: 'active', guardians: [restricted, other], createdAt: 't', updatedAt: 't',
} as unknown as Student;

describe('co-guardian contact restriction (CORE-11.B07)', () => {
  it('staff see every guardian\'s contact, and the restriction', () => {
    const [g1] = studentEntityToDto(student).guardians!;
    expect(g1).toMatchObject({ email: 'ram@example.test', phone: '9800000001', contactRestricted: true });
  });

  it('another guardian does not see the restricted guardian\'s email, phones or address', () => {
    const [g1, g2] = studentResponseForPortal(student, 'mother-user').guardians!;
    expect(g1).toMatchObject({ firstName: 'Ram', lastName: 'Rai', relationship: 'father', contactRestricted: true });
    for (const field of ['email', 'phone', 'phoneType', 'alternatePhone', 'address']) expect(g1).not.toHaveProperty(field);
    expect(g2).toMatchObject({ email: 'sita@example.test', phone: '9800000003' });
  });

  it('the restricted guardian still sees their own contact details', () => {
    const [g1] = studentResponseForPortal(student, 'father-user').guardians!;
    expect(g1).toMatchObject({ email: 'ram@example.test', phone: '9800000001' });
  });

  it('a guardian with no restriction is unchanged for portal readers', () => {
    const plain = { ...student, guardians: [{ ...restricted, contactRestricted: undefined }] } as unknown as Student;
    expect(studentResponseForPortal(plain, 'someone').guardians![0]).toMatchObject({ email: 'ram@example.test' });
  });

  it('the restriction is saved from the request, and absent unless set', () => {
    const entity = createStudentDtoToEntity({
      schoolId: 's', firstName: 'A', lastName: 'B', dateOfBirth: '2015-01-01', gender: 'female', currentGradeLevel: '5',
      guardians: [{ relationship: 'father', firstName: 'R', lastName: 'R', contactRestricted: true }, { relationship: 'mother', firstName: 'S', lastName: 'R' }],
    } as never);
    expect(entity.guardians![0].contactRestricted).toBe(true);
    expect(entity.guardians![1]).not.toHaveProperty('contactRestricted');
  });

  it('getStudent masks for a student-level (portal) scope and not for a school scope', async () => {
    const read = async (scopeType: 'student' | 'school') => {
      const svc = Object.create(StudentsService.prototype) as StudentsService;
      Object.assign(svc, {
        logger: { debug: jest.fn() },
        dynamoDBClient: { getSystemClient: () => ({}), query: async () => ({ items: [] }), getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(student) },
        dataScopeService: { resolveScope: jest.fn().mockResolvedValue({ type: scopeType, schoolId: student.primarySchoolId }), isStudentInScope: jest.fn().mockReturnValue(true) },
      });
      return (await svc.getStudent(student.studentId, { tenantId: 't1', userId: 'mother-user', jwtToken: 'j', role: 'User' } as never)) as StudentResponseDto;
    };
    expect((await read('student')).guardians![0]).not.toHaveProperty('email');
    expect((await read('school')).guardians![0]).toHaveProperty('email', 'ram@example.test');
  });
});
