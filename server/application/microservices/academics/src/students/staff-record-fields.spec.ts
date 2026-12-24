import { describe, expect, it, jest } from '@jest/globals';
import { DataScopeService } from '../common/services/data-scope.service';
import { StudentsService } from './students.service';

const SCHOOL = 'school-1';
const student = {
  studentId: 's1', entityType: 'STUDENT', primarySchoolId: SCHOOL, firstName: 'Sam', lastName: 'Test',
  email: 'pupil@example.test', phone: '555-0150', address: { street1: 'HOME STREET' },
  ethnicity: 'ETHNICITY', homeLanguage: 'HOME-LANGUAGE', belowPovertyLine: true, scholarshipCategory: 'SCHOLARSHIP',
  guardians: [{ guardianId: 'g1', firstName: 'Pat', lastName: 'Adult', phone: '555-0111', email: 'adult@example.test', alternatePhone: '555-0122', employer: 'EMPLOYER', address: { street1: 'ADULT STREET' } }],
};

async function read(role: string, method: 'getStudent' | 'getStudentProfile') {
  const ddb = {
    getClient: jest.fn(async () => ({})),
    query: jest.fn(async () => ({ items: [], hasMore: false })),
    queryGSI: jest.fn(async () => ({ items: [], hasMore: false })),
    getItem: jest.fn(async () => student),
    batchGetItems: jest.fn(async () => []),
  };
  const identity = { getUserRole: jest.fn(async () => ({ role, staffId: 'staff-1' })), getAcademicYears: jest.fn(async () => []) };
  const scope = new DataScopeService(identity as never, ddb as never);
  // Every staff role here has the student in scope; which fields it gets is what is tested.
  jest.spyOn(scope, 'resolveScope').mockResolvedValue({ type: role === 'Teacher' ? 'section' : 'school', schoolId: SCHOOL, role } as never);
  jest.spyOn(scope, 'isStudentInScope').mockReturnValue(true);
  jest.spyOn(scope, 'checkStudentInScope').mockResolvedValue(true);
  const service = new (StudentsService as unknown as new (...a: unknown[]) => StudentsService)(
    ddb, {}, identity, {}, scope, { getStudentEnrollmentHistory: async () => [] }, {}, {}, {});
  const ctx = { tenantId: 't', userId: 'u', email: 'u@example.test', role: 'StandardUser', jwtToken: 'jwt', username: 'u' } as never;
  return JSON.stringify(await service[method]('s1', ctx, SCHOOL));
}

const CONTACT = ['adult@example.test', '555-0122', 'EMPLOYER', 'ADULT STREET', 'pupil@example.test', '555-0150'];
const DEMOGRAPHIC = ['ETHNICITY', 'HOME-LANGUAGE', 'belowPovertyLine'];

describe.each(['getStudent', 'getStudentProfile'] as const)('%s for staff', (method) => {
  it('gives a teacher the number to call and the home address, and no other contact or demographics', async () => {
    const json = await read('Teacher', method);
    expect(json).toContain('555-0111');
    expect(json).toContain('HOME STREET');
    for (const hidden of [...CONTACT, ...DEMOGRAPHIC, 'SCHOLARSHIP']) expect(json).not.toContain(hidden);
  });

  it.each(['Accountant', 'Staff', 'Nurse'])('gives %s contacts in full and no demographics', async (role) => {
    const json = await read(role, method);
    for (const kept of CONTACT) expect(json).toContain(kept);
    for (const hidden of DEMOGRAPHIC) expect(json).not.toContain(hidden);
  });

  it.each(['Principal', 'VicePrincipal', 'Counselor', 'TenantAdmin'])('gives %s the whole record', async (role) => {
    const json = await read(role, method);
    for (const kept of [...CONTACT, ...DEMOGRAPHIC, 'SCHOLARSHIP', '555-0111']) expect(json).toContain(kept);
  });
});
