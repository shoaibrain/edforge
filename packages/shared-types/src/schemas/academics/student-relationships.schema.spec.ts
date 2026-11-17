import { guardianResponseSchema, studentResponseSchema } from './student.schema';
import {
  createStudentLoginSchema,
  guardianDirectoryItemSchema,
  guardianDirectoryPageSchema,
  guardianDirectoryQuerySchema,
  historicalStudentSchema,
  studentLoginResultSchema,
} from './student-relationships.schema';

const STUDENT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333';

describe('relationship lifecycle types (CORE-11.B00)', () => {
  it('a guardian may carry a contact restriction (11.B07)', () => {
    const g = { relationship: 'mother', firstName: 'Sita', lastName: 'Rai', contactRestricted: true };
    expect(guardianResponseSchema.parse(g).contactRestricted).toBe(true);
    expect(guardianResponseSchema.parse({ ...g, contactRestricted: undefined }).contactRestricted).toBeUndefined();
  });

  it('a directory item groups one guardian\'s students and may mask contact (11.B05)', () => {
    const item = {
      key: 'g-1', firstName: 'Sita', lastName: 'Rai', contactMasked: true, linkStatus: 'linked',
      students: [{ studentId: STUDENT, firstName: 'Asha', lastName: 'Rai', currentGradeLevel: '5', relationship: 'mother', linkStatus: 'linked' }],
    };
    expect(guardianDirectoryItemSchema.parse(item)).toEqual(item);
    expect(guardianDirectoryItemSchema.safeParse({ ...item, students: [] }).success).toBe(false);
    expect(guardianDirectoryPageSchema.parse({ items: [item], hasMore: false, total: 1 }).total).toBe(1);
  });

  it('the directory query filters by link status and caps the limit', () => {
    expect(guardianDirectoryQuerySchema.parse({ search: '  rai ', linkStatus: 'missing', limit: '20' })).toEqual({ search: 'rai', linkStatus: 'missing', limit: 20 });
    expect(guardianDirectoryQuerySchema.safeParse({ linkStatus: 'green' }).success).toBe(false);
    expect(guardianDirectoryQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });

  it('the historical projection names the old school and carries no guardians (11.B03)', () => {
    const view = {
      historical: true, studentId: STUDENT, schoolId: SCHOOL, historicalSchoolId: OLD, firstName: 'Asha', lastName: 'Rai', fullName: 'Asha Rai',
      currentGradeLevel: '6', status: 'active', enrollmentsAtSchool: [{ academicYearId: 'ay-1', gradeLevel: '5', status: 'transferred', exitWithdrawDate: '2026-08-01' }],
    };
    expect(historicalStudentSchema.parse(view)).toEqual(view);
    expect('guardians' in historicalStudentSchema.parse({ ...view, guardians: [] })).toBe(false);
  });

  it('a student login is created on request, optionally for a given email (11.B06)', () => {
    expect(createStudentLoginSchema.parse({})).toEqual({});
    expect(createStudentLoginSchema.parse({ email: 'asha@example.test' })).toEqual({ email: 'asha@example.test' });
    expect(createStudentLoginSchema.safeParse({ password: 'x' }).success).toBe(false);
    expect(studentLoginResultSchema.parse({ studentId: STUDENT, loginStatus: 'invited' }).loginStatus).toBe('invited');
  });

  it('a student response may say whether a login exists', () => {
    expect(studentResponseSchema.shape.hasLogin.safeParse(true).success).toBe(true);
  });
});
