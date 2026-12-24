import { describe, expect, it, jest } from '@jest/globals';
import 'reflect-metadata';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { DEFAULT_ROLE_PERMISSIONS } from '../../../identity/src/common/entities/role-assignment.entity';
import { DataScopeService } from '../common/services/data-scope.service';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { StudentTimelineService } from './student-timeline.service';
import { StudentsController } from './students.controller';
import { StudentsService } from './students.service';

const SCHOOL = 'school-1';
const ctx = { tenantId: 't', userId: 'user-me', email: 'me@example.test', role: 'StandardUser', jwtToken: 'jwt', username: 'user-me' } as never;

const student = {
  studentId: 'me', entityType: 'STUDENT', primarySchoolId: SCHOOL, portalUserId: 'user-me', firstName: 'Me', lastName: 'Test',
  notes: 'STAFF NOTE', specialPrograms: ['PROGRAMME'], belowPovertyLine: true,
  disabilities: [{ descriptor: 'd', notes: 'STAFF NOTE ON DISABILITY' }],
  guardians: [
    { guardianId: 'g1', firstName: 'Restricted', lastName: 'Adult', phone: '555-0100', email: 'r@example.test', employer: 'Workplace Ltd', contactRestricted: true },
    { guardianId: 'g2', firstName: 'Other', lastName: 'Adult', phone: '555-0199' },
  ],
  emergencyContacts: [{ name: 'Restricted Adult', relationship: 'x', phone: '555 0100' }, { name: 'Other Adult', relationship: 'y', phone: '555-0199' }],
};
const enrollment = { enrollmentId: 'e1', studentId: 'me', schoolId: SCHOOL, academicYearId: 'ay1', gradeLevel: '7', status: 'enrolled', notes: 'STAFF NOTE ON ENROLLMENT' };

const ddb = {
  getClient: jest.fn(async () => ({})),
  query: jest.fn(async () => ({ items: [], hasMore: false })),
  queryGSI: jest.fn(async (...args: unknown[]) => ({ items: args[3] === 'STUDENT#' ? [student] : [enrollment], hasMore: false })),
  getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => (key.endsWith('me') ? student : key.includes('ENROLL') ? enrollment : null)),
  batchGetItems: jest.fn(async () => [student]),
};
const identity = (role: string) => ({ getUserRole: jest.fn(async () => ({ role })), getAcademicYears: jest.fn(async () => []) });

function services(role: string) {
  const scope = new DataScopeService(identity(role) as never, ddb as never);
  const quiet = { debug() {}, warn() {}, log() {}, error() {} };
  const enrollments = Object.create(EnrollmentService.prototype);
  Object.assign(enrollments, { dynamoDBClient: ddb, dataScopeService: scope, logger: quiet });
  const students = new (StudentsService as unknown as new (...a: unknown[]) => StudentsService)(
    ddb, {}, identity(role), {}, scope, { getStudentEnrollmentHistory: async () => [] }, {}, {}, {});
  return { students, enrollments, timeline: new StudentTimelineService(ddb as never, identity(role) as never, scope) };
}

const reads = async (role: string) => {
  const s = services(role);
  return JSON.stringify([
    await s.students.getStudentProfile('me', ctx, SCHOOL),
    await s.students.getStudent('me', ctx, SCHOOL),
    await s.enrollments.getStudentEnrollmentHistory('me', ctx, SCHOOL),
    await s.timeline.getTimeline({ studentId: 'me', schoolId: SCHOOL }, ctx),
  ]);
};

describe("a student's own record", () => {
  it('leaves out staff notes, programmes, the poverty flag and a restricted adult’s contacts', async () => {
    const json = await reads('Student');
    for (const hidden of ['STAFF NOTE', 'PROGRAMME', 'belowPovertyLine', '555-0100', '555 0100', 'r@example.test', 'Workplace Ltd']) {
      expect(json).not.toContain(hidden);
    }
    expect(json).toContain('555-0199');
    expect(json).toContain('Restricted');
  });

  it('is unchanged for staff', async () => {
    const json = await reads('Principal');
    for (const kept of ['STAFF NOTE', 'STAFF NOTE ON ENROLLMENT', 'PROGRAMME', 'belowPovertyLine', '555-0100', '555 0100', 'Workplace Ltd']) {
      expect(json).toContain(kept);
    }
  });
});

describe('lists of past student imports', () => {
  it.each(['listGenericImportJobs', 'getGenericImportJob', 'listIemisImportJobs', 'getIemisImportJob'] as const)(
    '%s needs the right to create students, which no family account holds',
    (handler) => {
      expect(Reflect.getMetadata(PERMISSION_KEY, StudentsController.prototype[handler])).toMatchObject({ resource: 'students', action: 'create' });
      for (const role of ['Student', 'Parent'] as const) {
        const held = (DEFAULT_ROLE_PERMISSIONS as never as Record<string, string[]>)[role];
        expect(held).toContain('students:view');
        expect(held).not.toContain('students:create');
        expect(held).not.toContain('students:*');
      }
    },
  );
});
