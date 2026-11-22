/**
 * The request bodies the older A1 suites now build through the shared-types
 * create schemas (staff, course, grading period, SEA → ESC → LEA), so a
 * contract change breaks here rather than as a 400 against a deployed stage.
 */
import {
  createCourseSchema,
  createEducationServiceCenterSchema,
  createGradingPeriodSchema,
  createLocalEducationAgencySchema,
  createStaffSchema,
  createStateEducationAgencySchema,
} from '@aibrains/shared-types';
import { courseBody, escBody, gradingPeriodBody, leaBody, seaBody, staffBody } from './lib/academics-contracts';

const schoolId = '11111111-1111-4111-8111-111111111111';
const seaId = '22222222-2222-4222-8222-222222222222';
const escId = '33333333-3333-4333-8333-333333333333';

describe('A1 suite request bodies', () => {
  it('staff: primarySchoolId and a role, defaulting to teacher and today', () => {
    const body = staffBody({ schoolId, staffUniqueId: 'STF-1', firstName: 'Ada', lastSurname: 'Teacher', email: 'ada@example.com' });
    expect(createStaffSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ primarySchoolId: schoolId, role: 'teacher', employmentType: 'full_time' });
    expect(body.hireDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(staffBody({ schoolId, staffUniqueId: 'STF-2', firstName: 'Jo', lastSurname: 'C', email: 'jo@example.com', role: 'counselor' }).role).toBe('counselor');
  });

  it('staff: a role outside the enum is refused', () => {
    expect(() => staffBody({ schoolId, staffUniqueId: 'STF-3', firstName: 'X', lastSurname: 'Y', email: 'x@example.com', role: 'Teacher' as never })).toThrow();
  });

  it('course: the suites keep their fields, with enum values the schema accepts', () => {
    const body = courseBody({ schoolId, runId: 'A1', grade: '9' }, {
      courseCode: 'CRS-AB12', courseName: 'Algebra I', courseType: 'required', creditType: 'academic', gradeLevels: ['9', '10'], credits: 1,
    });
    expect(createCourseSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ courseCode: 'CRS-AB12', gradeLevels: ['9', '10'], typicalDuration: 'year' });
    expect(() => courseBody({ schoolId, runId: 'A1', grade: '9' }, { courseType: 'core' as never })).toThrow();
    expect(() => courseBody({ schoolId, runId: 'A1', grade: '9' }, { creditType: 'regular' as never })).toThrow();
  });

  it('grading period: termType is required', () => {
    const body = gradingPeriodBody({ name: 'Fall Semester', termType: 'semester', sequence: 1, startDate: '2026-08-01', endDate: '2026-12-20' });
    expect(createGradingPeriodSchema.parse(body)).toEqual(body);
    expect(() => createGradingPeriodSchema.parse({ ...body, termType: undefined })).toThrow();
  });

  it('EdOrg: SEA, then an ESC under it, then an LEA under both', () => {
    const sea = seaBody({ stateEducationAgencyId: 100001, nameOfInstitution: 'State Department of Education', webSite: 'https://example.org' });
    expect(createStateEducationAgencySchema.parse(sea)).toEqual(sea);
    const esc = escBody({ educationServiceCenterId: 100002, nameOfInstitution: 'Region 10', stateEducationAgencyId: seaId });
    expect(createEducationServiceCenterSchema.parse(esc)).toEqual(esc);
    const leaInput = {
      localEducationAgencyId: 100003, nameOfInstitution: 'Allen ISD', leaCategoryDescriptor: 'Independent' as const,
      stateEducationAgencyId: seaId, educationServiceCenterId: escId,
    };
    const lea = leaBody(leaInput);
    expect(createLocalEducationAgencySchema.parse(lea)).toEqual(lea);
    expect(lea).toMatchObject({ stateEducationAgencyId: seaId, educationServiceCenterId: escId });
    expect(() => leaBody({ ...leaInput, leaCategoryDescriptor: 'Charter' as never })).toThrow();
  });
});
