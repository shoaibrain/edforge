/**
 * The request bodies the older A1 suites now build through the shared-types
 * create schemas (staff, course, grading period, SEA → ESC → LEA), so a
 * contract change breaks here rather than as a 400 against a deployed stage.
 */
import {
  bulkAttendanceResponseSchema,
  createClassPeriodSchema,
  createCourseSchema,
  createEnrollmentSchema,
  createEducationServiceCenterSchema,
  createGradingPeriodSchema,
  createLocalEducationAgencySchema,
  createStaffSchema,
  createSectionSchema,
  createStateEducationAgencySchema,
  createStudentSchema,
  recordAssignmentGradeSchema,
} from '@aibrains/shared-types';
import {
  attendanceReadBackMismatches, bulkAttendanceCounts, classPeriodBody, courseBody, courseUpdateMismatch, enrollmentBody, escBody, gradingPeriodBody, leaBody,
  periodSlotsWithin, recordGradeBody, schoolGrade, schoolGradesFor, seaBody, sectionBody, sectionRefusalMismatch, staffBody, studentBody, withinSchoolHours,
} from './lib/academics-contracts';

const schoolId = '11111111-1111-4111-8111-111111111111';
const seaId = '22222222-2222-4222-8222-222222222222';
const escId = '33333333-3333-4333-8333-333333333333';
const studentId = '44444444-4444-4444-8444-444444444444';
const yearId = '55555555-5555-4555-8555-555555555555';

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

  it('student: currentGradeLevel in the school\'s own code, a studentNumber of at most 20 characters', () => {
    const enabled = ['PG', 'LKG', '9', '10', '11', '12'];
    const grade = schoolGradesFor(enabled, ['10'])[0] ?? schoolGrade(enabled);
    const body = studentBody(
      { schoolId, grade, firstName: 'FullStudent', lastName: 'One', dateOfBirth: '2008-03-15', gender: 'male' },
      { studentNumber: 'F-12345678-ABCD', enrollmentDate: '2026-04-14' },
    );
    expect(createStudentSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ schoolId, currentGradeLevel: '10', enrollmentDate: '2026-04-14' });
    expect(body).not.toHaveProperty('gradeLevel');
    expect(schoolGradesFor(['09', '10'], ['9'])).toEqual(['09']);
    expect(() => studentBody({ schoolId, grade, firstName: 'A', lastName: 'One', dateOfBirth: '2008-03-15', gender: 'male' }, { studentNumber: 'STU-FULL-1763830000000-ABCD' })).toThrow();
  });

  it('enrollment: the entry date is enrollmentDate, the type defaults to new', () => {
    const body = enrollmentBody({ studentId, schoolId, academicYearId: yearId, grade: '10', entryDate: '2000-01-01' });
    expect(createEnrollmentSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ gradeLevel: '10', enrollmentDate: '2000-01-01', enrollmentType: 'new' });
  });

  it('roster enrollment: the student at the school for the year, in the school\'s grade, entering on the year\'s first day', () => {
    const grade = schoolGradesFor(['9', '10', '11', '12'], ['10'])[0];
    const body = enrollmentBody({ studentId, schoolId, academicYearId: yearId, grade, entryDate: '2026-08-15' }, { primarySchool: true });
    expect(createEnrollmentSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ studentId, schoolId, academicYearId: yearId, gradeLevel: '10', enrollmentDate: '2026-08-15', primarySchool: true });
    expect(() => enrollmentBody({ studentId, schoolId, academicYearId: yearId, grade, entryDate: '15/08/2026' })).toThrow();
    expect(() => enrollmentBody({ studentId: 'not-a-uuid', schoolId, academicYearId: yearId, grade, entryDate: '2026-08-15' })).toThrow();
  });

  it('course update: seen through the patched name and updatedAt past createdAt (the response has no version)', () => {
    const course = { courseName: 'Algebra I (Updated)', createdAt: '2026-11-20T10:00:00.000Z', updatedAt: '2026-11-20T10:00:05.000Z' };
    expect(courseUpdateMismatch(course, 'Algebra I (Updated)')).toBeUndefined();
    expect(courseUpdateMismatch({ ...course, courseName: 'Algebra I' }, 'Algebra I (Updated)')).toMatch(/courseName/);
    expect(courseUpdateMismatch({ ...course, updatedAt: course.createdAt }, 'Algebra I (Updated)')).toMatch(/not after createdAt/);
    expect(courseUpdateMismatch({ courseName: 'Algebra I (Updated)' }, 'Algebra I (Updated)')).toMatch(/missing/);
  });

  it('record grade: the body meets the record schema; only a 400/404 naming the section counts as the section refusal', () => {
    const body = recordGradeBody({
      studentId, schoolId, courseId: seaId, sectionId: escId, termId: 'term-73-AB12', academicYearId: yearId, teacherId: escId,
      assignmentId: 'ASGN-AB12', assignmentName: 'Invalid Section Assignment', earnedPoints: 80, possiblePoints: 100,
    });
    expect(recordAssignmentGradeSchema.parse(body)).toEqual(body);
    expect(body.assignment).toMatchObject({ assignmentType: 'homework', earnedPoints: 80, possiblePoints: 100 });
    expect(sectionRefusalMismatch(404, '{"code":"SECTION_NOT_FOUND","message":"Section x not found"}')).toBeUndefined();
    expect(sectionRefusalMismatch(409, '{"message":"Grade ... is already finalized"}')).toMatch(/got 409/);
    expect(sectionRefusalMismatch(201, null)).toMatch(/got 201/);
    expect(sectionRefusalMismatch(400, '{"message":"Bad Request"}')).toMatch(/does not name the section/);
  });

  it('class periods: slots inside the school\'s hours, never a hard-coded 08:00', () => {
    const hours = { startTime: '10:00', endTime: '16:00' };
    const slots = periodSlotsWithin(hours, 2);
    expect(slots).toEqual([{ startTime: '10:00', endTime: '10:45' }, { startTime: '10:50', endTime: '11:35' }]);
    for (const slot of slots) expect(withinSchoolHours(slot, hours)).toBe(true);
    expect(withinSchoolHours({ startTime: '08:00', endTime: '08:50' }, hours)).toBe(false);
    expect(withinSchoolHours({ startTime: '15:30', endTime: '16:15' }, hours)).toBe(false);
    expect(() => periodSlotsWithin({ startTime: '10:00', endTime: '10:30' }, 1)).toThrow();
    const body = classPeriodBody({ name: 'Period 1 (12345)', sortOrder: 0, slot: slots[0] });
    expect(createClassPeriodSchema.parse(body)).toEqual(body);
  });

  it('section: the schedule refs ride on the create schema; absent refs are left out', () => {
    const ids = { courseOfferingId: studentId, classPeriodId: yearId, locationId: escId };
    const body = sectionBody({ courseId: seaId, schoolId, academicYearId: yearId, teacherId: escId, sectionNumber: 'S1', maxEnrollment: 30, ...ids });
    expect(createSectionSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ maxEnrollment: 30, ...ids });
    expect(sectionBody({ courseId: seaId, schoolId, academicYearId: yearId, teacherId: escId, sectionNumber: 'S1', classPeriodId: '' })).not.toHaveProperty('classPeriodId');
  });

  it('bulk attendance: created, updated and errors are reported apart; a drifted response throws with the Zod issues', () => {
    const res = { success: true, date: '2026-11-20', schoolId, totalProcessed: 8, recordsCreated: 6, recordsUpdated: 2, errors: [] };
    expect(bulkAttendanceResponseSchema.parse(res)).toMatchObject(res);
    expect(bulkAttendanceCounts(res)).toEqual({ created: 6, updated: 2, errors: 0 });
    expect(bulkAttendanceCounts({ ...res, recordsCreated: 0, recordsUpdated: 7, errors: [{ studentId, error: 'x' }] })).toEqual({ created: 0, updated: 7, errors: 1 });
    expect(() => bulkAttendanceCounts({ recorded: 8, errors: [] })).toThrow(/does not match the contract: .*recordsCreated/);
  });

  it('bulk attendance read-back: missing, wrong-status and unsent rows are reported', () => {
    const sent = [{ studentId: 'a', status: 'present' }, { studentId: 'b', status: 'late' }];
    expect(attendanceReadBackMismatches(sent, { items: [{ studentId: 'a', status: 'present' }, { studentId: 'b', status: 'late' }], hasMore: false })).toEqual([]);
    expect(attendanceReadBackMismatches(sent, { items: [{ studentId: 'b', status: 'absent' }, { studentId: 'c', status: 'present' }] }))
      .toEqual(['a: missing', 'b: absent, expected late', 'c: not sent']);
    expect(attendanceReadBackMismatches(sent, { rows: [] })).toEqual(['The response has no items array']);
  });
});
