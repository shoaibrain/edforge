/**
 * Section Enrollment Service Unit Tests
 *
 * Tests student enrollment in course sections, including:
 * enroll/drop lifecycle, capacity enforcement, roster queries,
 * and student section listing.
 */

import { SectionRulesService } from './section-rules.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { SectionEnrollmentService } from './section-enrollment.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { RequestContext } from '../common/entities/base.entity';
import { CourseSection } from '../common/entities/course.entity';
import { SectionEnrollment } from '../common/entities/section-enrollment.entity';

// ============================================
// Mocks
// ============================================

const mockDynamoDBClient = {
  getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
  getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
  getItem: jest.fn(),
  putItem: jest.fn(),
  updateItem: jest.fn(),
  deleteItem: jest.fn(),
  query: jest.fn(),
  queryGSI: jest.fn(),
  transactWrite: jest.fn().mockResolvedValue(undefined),
  batchGetItems: jest.fn(),
};

const mockEventsService = {
  publishStudentSectionEnrolled: jest.fn().mockResolvedValue(undefined),
  publishStudentSectionDropped: jest.fn().mockResolvedValue(undefined),
};

const mockDataScopeService = {
  getSchoolIdsForUser: jest.fn().mockResolvedValue(['school-001']),
  hasAccessToSchool: jest.fn().mockResolvedValue(true),
  resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-001' }),
  isSectionInScope: jest.fn().mockReturnValue(true),
  isStudentInScope: jest.fn().mockReturnValue(true),
};

// ============================================
// Fixtures
// ============================================

const mockContext: RequestContext = {
  userId: 'admin-user-001',
  tenantId: 'tenant-001',
  email: 'admin@school.edu',
  role: 'TenantAdmin',
  jwtToken: 'mock-jwt-token',
};

function makeMockSection(overrides: Partial<CourseSection> = {}): CourseSection {
  return {
    tenantId: 'tenant-001',
    entityKey: 'SECTION#school-001#section-001',
    entityType: 'SECTION',
    sectionId: 'section-001',
    courseId: 'course-001',
    courseCode: 'MATH101',
    courseName: 'Algebra 1',
    schoolId: 'school-001',
    academicYearId: 'year-001',
    sectionNumber: '001',
    primaryTeacherId: 'teacher-001',
    maxEnrollment: 30,
    currentEnrollment: 10,
    isActive: true,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    createdBy: 'admin-user-001',
    updatedBy: 'admin-user-001',
    version: 1,
    gsi1pk: 'TENANT#tenant-001#SCHOOL#school-001',
    gsi1sk: 'SECTION#course-001#001',
    ...overrides,
  };
}

function makeMockEnrollment(overrides: Partial<SectionEnrollment> = {}): SectionEnrollment {
  return {
    tenantId: 'tenant-001',
    entityKey: 'SEC_ENROLL#school-001#section-001#student-001',
    entityType: 'SEC_ENROLL',
    studentId: 'student-001',
    sectionId: 'section-001',
    courseId: 'course-001',
    schoolId: 'school-001',
    academicYearId: 'year-001',
    studentName: 'John Doe',
    courseCode: 'MATH101',
    courseName: 'Algebra 1',
    sectionNumber: '001',
    isActive: true,
    enrolledAt: '2025-01-15T00:00:00.000Z',
    enrolledBy: 'admin-user-001',
    createdAt: '2025-01-15T00:00:00.000Z',
    createdBy: 'admin-user-001',
    updatedAt: '2025-01-15T00:00:00.000Z',
    updatedBy: 'admin-user-001',
    version: 1,
    gsi1pk: 'TENANT#tenant-001#SCHOOL#school-001',
    gsi1sk: 'SEC_ENROLL#section-001#JOHN DOE',
    gsi2pk: 'student-001',
    gsi2sk: 'SEC_ENROLL#year-001#MATH101',
    ...overrides,
  };
}

// ============================================
// Tests
// ============================================

const mockSectionRules = { schoolDays: jest.fn().mockResolvedValue([0, 1, 2, 3, 4, 5]), yearSections: jest.fn().mockResolvedValue([]), periodDetails: jest.fn().mockResolvedValue({ times: new Map(), names: new Map(), periods: [] }) };

describe('SectionEnrollmentService', () => {
  let service: SectionEnrollmentService;

  afterAll(() => {
    delete process.env.CORE_FLAGS_JSON;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.CORE_FLAGS_JSON = '{}';

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SectionEnrollmentService,
        { provide: DynamoDBClientService, useValue: mockDynamoDBClient },
        { provide: AcademicsEventsService, useValue: mockEventsService },
        { provide: DataScopeService, useValue: mockDataScopeService },
        { provide: SectionRulesService, useValue: mockSectionRules },
        AcademicAuditService,
      ],
    }).compile();

    service = module.get<SectionEnrollmentService>(SectionEnrollmentService);
  });

  // ------------------------------------------
  // enrollStudent
  // ------------------------------------------
  describe('enrollStudent', () => {
    const activeStudent = {
      entityType: 'STUDENT',
      firstName: 'Alice',
      lastName: 'Wonder',
      status: 'active',
      studentNumber: 'S001',
      currentGradeLevel: '9',
    };
    const activeAnnualEnrollment = { entityType: 'ENROLLMENT', status: 'active' };

    beforeEach(() => {
      // enrollStudent reads section -> student -> annual enrollment, then writes
      // atomically via transactWrite (Put enrollment + Update section counter).
      mockDynamoDBClient.getItem
        .mockResolvedValueOnce(makeMockSection())        // section
        .mockResolvedValueOnce(activeStudent)            // student (SP4-3)
        .mockResolvedValueOnce(activeAnnualEnrollment);  // annual enrollment (SP5-1)
    });

    it('refuses a start date it cannot place inside the school year, and writes nothing', async () => {
      await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext, '2025-05-01'))
        .rejects.toMatchObject({ response: { code: 'SECTION_BEGIN_DATE_INVALID' } });
      expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    describe('with a start date', () => {
      const identity = {
        getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
        getAcademicYear: jest.fn().mockResolvedValue({ startDate: '2025-04-01', endDate: '2026-03-31' }),
      };
      const enroll = () => service.enrollStudent('section-001', 'school-001', 'student-001', mockContext, '2025-05-01');
      beforeEach(() => { (service as unknown as { identityClient: unknown }).identityClient = identity; });

      it('stores it on the association', async () => {
        await enroll();
        const writes = mockDynamoDBClient.transactWrite.mock.calls[0].flatMap((a: unknown) => (Array.isArray(a) ? a : []));
        expect(writes).toContainEqual(expect.objectContaining({
          Put: expect.objectContaining({ Item: expect.objectContaining({ entityType: 'SEC_ENROLL', beginDate: '2025-05-01' }) }),
        }));
      });

      it('refuses a day the student was already in this classroom', async () => {
        mockDynamoDBClient.getItem.mockResolvedValueOnce(makeMockEnrollment({ isActive: false, endDate: '2025-05-01' }));
        await expect(enroll()).rejects.toMatchObject({ response: { code: 'SECTION_BEGIN_DATE_INVALID', meta: { endDate: '2025-05-01' } } });
        expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
      });
    });

    describe('roster checks (ACAD-3.B01, acadEnrollRosterChecks)', () => {
      const other = (o: object) => ({ ...makeMockSection(), sectionId: 'section-002', sectionNumber: '002', ...o });
      const chain = (others: object[]) => {
        mockDynamoDBClient.getItem.mockReset();
        mockDynamoDBClient.getItem.mockResolvedValueOnce(makeMockSection({ classPeriodId: 'period-1' })).mockResolvedValueOnce(activeStudent);
        for (const o of others) mockDynamoDBClient.getItem.mockResolvedValueOnce(o);
        mockDynamoDBClient.getItem.mockResolvedValueOnce(activeAnnualEnrollment);
        mockDynamoDBClient.queryGSI.mockResolvedValueOnce({
          items: others.map((o) => ({ schoolId: 'school-001', sectionId: (o as { sectionId: string }).sectionId })), hasMore: false,
        });
      };
      const setMode = (mode?: string) => {
        process.env.CORE_FLAGS_JSON = JSON.stringify(mode ? { academics: { acadEnrollRosterChecks: mode } } : {});
      };
      let metric: jest.SpyInstance;
      beforeEach(() => { metric = jest.spyOn(process.stdout, 'write').mockImplementation(() => true); });
      afterEach(() => { metric.mockRestore(); });

      it('enforce: refuses the same course twice in the year with the other classroom', async () => {
        setMode('enforce');
        chain([other({})]);
        await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext)).rejects.toMatchObject({
          status: 409, response: { code: 'SECTION_COURSE_ALREADY_TAKEN', meta: { sectionId: 'section-002' } },
        });
        expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
        expect(mockDynamoDBClient.queryGSI.mock.calls[0].slice(1, 6)).toEqual([
          'GSI2', 'student-001', 'SEC_ENROLL#year-001#', 'begins_with', 'isActive = :isActive AND tenantId = :tenantId AND schoolId = :schoolId',
        ]);
      });

      it('enforce: refuses a timetable clash with its day and period', async () => {
        setMode('enforce');
        chain([other({ courseId: 'course-002', meetings: [{ dayOfWeek: 3, classPeriodId: 'period-1' }] })]);
        await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext)).rejects.toMatchObject({
          response: { code: 'SECTION_STUDENT_CLASH', meta: { sectionId: 'section-002', dayOfWeek: 3, classPeriodId: 'period-1' } },
        });
        expect(mockSectionRules.schoolDays).toHaveBeenCalled();
      });

      it('warn: counts the refusal and enrolls', async () => {
        setMode('warn');
        chain([other({})]);
        mockDynamoDBClient.transactWrite.mockResolvedValue(undefined);
        await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext)).resolves.toBeDefined();
        expect(metric.mock.calls.map((c) => String(c[0])).join('')).toContain('AcadEnrollRosterCheck');
      });

      it('off: reads nothing more than before', async () => {
        setMode();
        mockDynamoDBClient.transactWrite.mockResolvedValue(undefined);
        await service.enrollStudent('section-001', 'school-001', 'student-001', mockContext);
        expect(mockDynamoDBClient.queryGSI).not.toHaveBeenCalled();
      });
    });

    describe('course grades (ACAD-2.B02, acadEnrollGradeCheck)', () => {
      const nineTenCourse = { entityType: 'COURSE', courseId: 'course-001', courseName: 'Algebra 1', gradeLevels: ['9', '10'] };
      const chain = (student: object, course: object | null) => {
        mockDynamoDBClient.getItem.mockReset();
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(makeMockSection())
          .mockResolvedValueOnce(student)
          .mockResolvedValueOnce(course)
          .mockResolvedValueOnce(activeAnnualEnrollment);
      };
      const setMode = (mode?: string) => {
        process.env.CORE_FLAGS_JSON = JSON.stringify(mode ? { academics: { acadEnrollGradeCheck: mode } } : {});
      };
      let metric: jest.SpyInstance;
      beforeEach(() => {
        setMode('enforce');
        metric = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
      });
      afterEach(() => {
        metric.mockRestore();
        delete process.env.CORE_FLAGS_JSON;
      });

      it('reads the section’s course', async () => {
        chain(activeStudent, nineTenCourse);
        await service.enrollStudent('section-001', 'school-001', 'student-001', mockContext);
        expect(mockDynamoDBClient.getItem).toHaveBeenCalledWith(
          expect.anything(),
          'tenant-001',
          'COURSE#school-001#course-001',
        );
      });

      it('refuses a student outside the course’s grades', async () => {
        chain({ ...activeStudent, currentGradeLevel: '8' }, nineTenCourse);
        await expect(
          service.enrollStudent('section-001', 'school-001', 'student-001', mockContext),
        ).rejects.toMatchObject({
          response: {
            code: 'SECTION_STUDENT_GRADE_NOT_IN_COURSE',
            meta: { studentGrade: '8', courseGrades: ['9', '10'] },
            message: 'Alice Wonder is in 8; Algebra 1 is for 9, 10.',
          },
        });
        expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
      });

      it('refuses a student with no current grade', async () => {
        chain({ ...activeStudent, currentGradeLevel: undefined }, nineTenCourse);
        await expect(
          service.enrollStudent('section-001', 'school-001', 'student-001', mockContext),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
      });

      it('accepts the same grade written another way', async () => {
        chain({ ...activeStudent, currentGradeLevel: 'Class 9' }, nineTenCourse);
        await expect(
          service.enrollStudent('section-001', 'school-001', 'student-001', mockContext),
        ).resolves.toBeDefined();
      });

      it('skips the check when the course lists no grades or is missing', async () => {
        chain({ ...activeStudent, currentGradeLevel: '3' }, { ...nineTenCourse, gradeLevels: [] });
        await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext)).resolves.toBeDefined();
        chain({ ...activeStudent, currentGradeLevel: '3' }, null);
        await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext)).resolves.toBeDefined();
      });

      it('warn: counts the mismatch and enrolls', async () => {
        setMode('warn');
        chain({ ...activeStudent, currentGradeLevel: '8' }, nineTenCourse);
        await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext)).resolves.toBeDefined();
        expect(metric.mock.calls.some(([line]) => String(line).includes('"AcadEnrollGradeMismatch":1'))).toBe(true);
      });

      it('off: does not read the course at all', async () => {
        setMode();
        mockDynamoDBClient.getItem.mockReset();
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(makeMockSection())
          .mockResolvedValueOnce({ ...activeStudent, currentGradeLevel: '8' })
          .mockResolvedValueOnce(activeAnnualEnrollment);
        await expect(service.enrollStudent('section-001', 'school-001', 'student-001', mockContext)).resolves.toBeDefined();
        expect(mockDynamoDBClient.getItem).toHaveBeenCalledTimes(3);
      });
    });

    it('should enroll a student successfully', async () => {
      const result = await service.enrollStudent('section-001', 'school-001', 'student-001', mockContext);

      expect(result).toBeDefined();
      expect(result.studentId).toBe('student-001');
      expect(result.sectionId).toBe('section-001');
      expect(result.enrolledAt).toBeDefined();
      expect(result.enrolledBy).toBe('admin-user-001');

      // Insert enrollment + increment section counter happen atomically.
      expect(mockDynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
      const items = mockDynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items[0].Put.Item.studentId).toBe('student-001');
      expect(items[0].Put.Item.sectionId).toBe('section-001');
      expect(items[1].Update.UpdateExpression).toContain('currentEnrollment = currentEnrollment + :inc');
      expect(items[1].Update.ExpressionAttributeValues[':inc']).toBe(1);
    });

    it('should throw NotFoundException if section does not exist', async () => {
      mockDynamoDBClient.getItem.mockReset();
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(
        service.enrollStudent('nonexistent', 'school-001', 'student-001', mockContext),
      ).rejects.toThrow(NotFoundException);

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException if section is inactive', async () => {
      mockDynamoDBClient.getItem.mockReset();
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection({ isActive: false }));

      await expect(
        service.enrollStudent('section-001', 'school-001', 'student-001', mockContext),
      ).rejects.toThrow(BadRequestException);

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException if section is at capacity', async () => {
      mockDynamoDBClient.getItem.mockReset();
      mockDynamoDBClient.getItem.mockResolvedValue(
        makeMockSection({ maxEnrollment: 30, currentEnrollment: 30 }),
      );

      await expect(
        service.enrollStudent('section-001', 'school-001', 'student-001', mockContext),
      ).rejects.toThrow(BadRequestException);

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('should throw ConflictException if student is already enrolled', async () => {
      // The conditional Put inside the transaction fails -> TransactionCanceled
      // with reasons[0] = ConditionalCheckFailed -> ConflictException.
      const txErr: any = new Error('transaction cancelled');
      txErr.name = 'TransactionCanceledException';
      txErr.CancellationReasons = [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }];
      mockDynamoDBClient.transactWrite.mockRejectedValueOnce(txErr);

      await expect(
        service.enrollStudent('section-001', 'school-001', 'student-001', mockContext),
      ).rejects.toThrow(ConflictException);
    });

    it.each(['ConditionalCheckFailed', 'TransactionConflict'])('maps %s at the school-enrollment check to 409 ENROLLMENT_CHANGED', async (code) => {
      const txErr: any = new Error('transaction cancelled');
      txErr.name = 'TransactionCanceledException';
      txErr.CancellationReasons = [{ Code: 'None' }, { Code: 'None' }, { Code: code }];
      mockDynamoDBClient.transactWrite.mockRejectedValueOnce(txErr);

      await expect(
        service.enrollStudent('section-001', 'school-001', 'student-001', mockContext),
      ).rejects.toMatchObject({ status: 409, response: { code: 'ENROLLMENT_CHANGED' } });
    });

    it('allows re-enrollment via the Put condition (attribute_not_exists OR isActive=false)', async () => {
      const result = await service.enrollStudent('section-001', 'school-001', 'student-001', mockContext);

      expect(result.studentId).toBe('student-001');
      const items = mockDynamoDBClient.transactWrite.mock.calls[0][1];
      // The Put condition permits inserting over a previously-dropped row.
      expect(items[0].Put.ConditionExpression).toContain('isActive = :false');
    });

    it('should populate denormalized fields from section data', async () => {
      await service.enrollStudent('section-001', 'school-001', 'student-001', mockContext);

      // The enrollment entity (inside the transaction Put) carries denormalized
      // section data.
      const putItem = mockDynamoDBClient.transactWrite.mock.calls[0][1][0].Put.Item;
      expect(putItem.courseId).toBe('course-001');
      expect(putItem.courseCode).toBe('MATH101');
      expect(putItem.courseName).toBe('Algebra 1');
      expect(putItem.sectionNumber).toBe('001');
      expect(putItem.academicYearId).toBe('year-001');
    });
  });

  // ------------------------------------------
  // dropStudent
  // ------------------------------------------
  describe('dropStudent', () => {
    beforeEach(() => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockEnrollment());
      mockDynamoDBClient.updateItem.mockResolvedValue(undefined);
    });

    it('should drop a student from a section', async () => {
      await service.dropStudent('section-001', 'school-001', 'student-001', mockContext);

      expect(mockDynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
      const items = mockDynamoDBClient.transactWrite.mock.calls[0][1];
      // soft-delete the enrollment
      expect(items[0].Update.Key.entityKey).toBe('SEC_ENROLL#school-001#section-001#student-001');
      expect(items[0].Update.ExpressionAttributeValues[':isActive']).toBe(false);
      expect(items[0].Update.ExpressionAttributeValues[':droppedBy']).toBe('admin-user-001');
      expect(items[0].Update.ExpressionAttributeValues[':dropReason']).toBe('other');
      expect(items[0].Update.ExpressionAttributeValues[':endDate']).toBe(new Date().toISOString().slice(0, 10));
      // decrement the section counter
      expect(items[1].Update.Key.entityKey).toBe('SECTION#school-001#section-001');
      expect(items[1].Update.UpdateExpression).toContain('currentEnrollment = currentEnrollment - :dec');
      expect(items[1].Update.ExpressionAttributeValues[':dec']).toBe(1);
    });

    it('stores the reason and end date with its audit row in the same transaction (ACAD-3.B04)', async () => {
      await service.dropStudent('section-001', 'school-001', 'student-001', mockContext, { reason: 'added_by_mistake', endDate: '2026-11-02' });

      const items = mockDynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items).toHaveLength(3);
      expect(items[0].Update.ExpressionAttributeValues).toMatchObject({ ':dropReason': 'added_by_mistake', ':endDate': '2026-11-02' });
      expect(items[2].Put.Item).toMatchObject({
        entityType: 'ACADEMIC_AUDIT', action: 'SECTION_STUDENT_DROPPED', reason: 'added_by_mistake',
        target: { type: 'StudentSectionAssociation', id: 'SEC_ENROLL#school-001#section-001#student-001' },
        after: { isActive: false, endDate: '2026-11-02', dropReason: 'added_by_mistake' },
      });
      expect(items[2].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    });

    it('refuses an end date before the student joined or more than a day ahead (ACAD-3.B04)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockEnrollment({ enrolledAt: '2026-10-01T08:00:00.000Z' }));
      await expect(service.dropStudent('section-001', 'school-001', 'student-001', mockContext, { endDate: '2026-09-30' }))
        .rejects.toMatchObject({ response: { code: 'SECTION_END_DATE_INVALID', meta: { endDate: '2026-09-30', enrolledOn: '2026-10-01' } } });
      await expect(service.dropStudent('section-001', 'school-001', 'student-001', mockContext, { endDate: '2999-01-01' }))
        .rejects.toMatchObject({ response: { code: 'SECTION_END_DATE_INVALID' } });
      expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('after a back-dated move, accepts a drop dated between the move\'s begin date and the day it was written (ACAD-REVIEW-29)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockEnrollment({ enrolledAt: '2026-10-20T08:00:00.000Z', beginDate: '2026-10-01' }));
      await service.dropStudent('section-001', 'school-001', 'student-001', mockContext, { endDate: '2026-10-10' });
      await expect(service.dropStudent('section-001', 'school-001', 'student-001', mockContext, { endDate: '2026-09-30' }))
        .rejects.toMatchObject({ response: { code: 'SECTION_END_DATE_INVALID', meta: { enrolledOn: '2026-10-01' } } });
    });

    it('should throw NotFoundException if enrollment does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(
        service.dropStudent('section-001', 'school-001', 'student-001', mockContext),
      ).rejects.toMatchObject({ status: 404, response: { code: 'SECTION_STUDENT_NOT_ENROLLED' } });

      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('carries the move\'s coded envelope: out of scope (ACAD-REVIEW-31)', async () => {
      mockDataScopeService.isSectionInScope.mockReturnValueOnce(false);
      await expect(service.dropStudent('section-001', 'school-001', 'student-001', mockContext))
        .rejects.toMatchObject({ status: 403, response: { code: 'SECTION_OUT_OF_SCOPE' } });
    });

    it('should throw NotFoundException if enrollment is already inactive', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(
        makeMockEnrollment({ isActive: false }),
      );

      await expect(
        service.dropStudent('section-001', 'school-001', 'student-001', mockContext),
      ).rejects.toThrow(NotFoundException);

      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('drops via a single read + one transaction (soft-delete, counter decrement, audit row)', async () => {
      await service.dropStudent('section-001', 'school-001', 'student-001', mockContext);

      const items = mockDynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items).toHaveLength(3);
      expect(mockDynamoDBClient.getItem).toHaveBeenCalledTimes(1);
    });

    it('maps a concurrent-race TransactionCanceledException to Conflict (not an unhandled 500)', async () => {
      const txErr: any = new Error('cancelled');
      txErr.name = 'TransactionCanceledException';
      // The enrollment soft-delete leg (index 0) lost a concurrency race.
      txErr.CancellationReasons = [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }];
      mockDynamoDBClient.transactWrite.mockRejectedValueOnce(txErr);

      await expect(
        service.dropStudent('section-001', 'school-001', 'student-001', mockContext),
      ).rejects.toMatchObject({ status: 409, response: { code: 'SECTION_ENROLLMENT_CHANGED' } });
    });
  });

  // ------------------------------------------
  // getSectionRoster
  // ------------------------------------------
  describe('getSectionRoster', () => {
    it('should return the section roster with enrolled students', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [
          makeMockEnrollment({ studentId: 'student-001', studentName: 'Alice' }),
          makeMockEnrollment({ studentId: 'student-002', studentName: 'Bob' }),
        ],
        hasMore: false,
      });

      const result = await service.getSectionRoster('section-001', 'school-001', mockContext);

      expect(result.sectionId).toBe('section-001');
      expect(result.courseName).toBe('Algebra 1');
      expect(result.sectionNumber).toBe('001');
      expect(result.students).toHaveLength(2);
      expect(result.totalCount).toBe(2);
      expect(result.students[0].studentId).toBe('student-001');
      expect(result.students[1].studentId).toBe('student-002');
    });

    it('should return empty roster for section with no students', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [],
        hasMore: false,
      });

      const result = await service.getSectionRoster('section-001', 'school-001', mockContext);

      expect(result.students).toHaveLength(0);
      expect(result.totalCount).toBe(0);
    });

    it('should throw NotFoundException if section does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(
        service.getSectionRoster('nonexistent', 'school-001', mockContext),
      ).rejects.toThrow(NotFoundException);
    });

    it('should query GSI1 with correct key pattern for section enrollments', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [],
        hasMore: false,
      });

      await service.getSectionRoster('section-001', 'school-001', mockContext);

      expect(mockDynamoDBClient.queryGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        'TENANT#tenant-001#SCHOOL#school-001',
        'SEC_ENROLL#section-001#',
        'begins_with',
        undefined,
        undefined,
        undefined,
        expect.any(Number),
        true,
        undefined,
      );
    });

    describe('every page and as of a date (#1664, #1665)', () => {
      const row = (studentId: string, extra: Record<string, unknown> = {}) => ({
        studentId, sectionId: 'section-001', isActive: true, enrolledAt: '2026-04-14T00:00:00Z', ...extra,
      });
      const key = (page: number) => Buffer.from(JSON.stringify({ page })).toString('base64');
      function serve(pages: unknown[][]) {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
        mockDynamoDBClient.queryGSI.mockImplementation(async (...args: any[]) => {
          const i = args[10]?.page ?? 0;
          return { items: pages[i] ?? [], hasMore: i + 1 < pages.length, lastEvaluatedKey: i + 1 < pages.length ? key(i + 1) : undefined };
        });
      }

      it('reads past the first page, even when it holds only ended rows', async () => {
        serve([[row('gone', { isActive: false, endDate: '2026-05-01' })], [row('a'), row('b')]]);
        const out = await service.getSectionRoster('section-001', 'school-001', mockContext);
        expect(out.students.map((s) => s.studentId)).toEqual(['a', 'b']);
        expect(mockDynamoDBClient.queryGSI).toHaveBeenCalledTimes(2);
      });

      it('with a date: a withdrawn student inside their span counts, a later joiner does not, a legacy string flag does', async () => {
        serve([[
          row('stays'),
          row('withdrawn', { isActive: false, endDate: '2026-06-10' }),
          row('left-before', { isActive: false, endDate: '2026-06-09' }),
          row('later', { enrolledAt: '2026-06-11T08:00:00Z' }),
          row('moved-out', { isActive: false, endDate: '2026-06-10', dropReason: 'moved' }),
          row('moved-in', { beginDate: '2026-06-10', enrolledAt: '2026-06-12T08:00:00Z' }),
          row('legacy', { isActive: 'true' }),
        ]]);
        const out = await service.getSectionRoster('section-001', 'school-001', mockContext, '2026-06-10');
        expect(out.students.map((s) => s.studentId)).toEqual(['stays', 'withdrawn', 'moved-in', 'legacy']);
      });
    });

  });

  // ------------------------------------------
  // getStudentSections
  // ------------------------------------------
  describe('getStudentSections', () => {
    it('should return all sections a student is enrolled in for an academic year', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [
          makeMockEnrollment({
            sectionId: 'section-001',
            courseCode: 'MATH101',
          }),
          makeMockEnrollment({
            sectionId: 'section-002',
            courseCode: 'ENG101',
            studentId: 'student-001',
          }),
        ],
        hasMore: false,
      });

      const result = await service.getStudentSections('student-001', 'year-001', mockContext);

      expect(result).toHaveLength(2);
      expect(result[0].sectionId).toBe('section-001');
      expect(result[1].sectionId).toBe('section-002');
    });

    it('should return empty array if student has no section enrollments', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [],
        hasMore: false,
      });

      const result = await service.getStudentSections('student-001', 'year-001', mockContext);

      expect(result).toHaveLength(0);
    });

    it('should query GSI2 with student ID and academic year', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [],
        hasMore: false,
      });

      await service.getStudentSections('student-001', 'year-001', mockContext);

      expect(mockDynamoDBClient.queryGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI2',
        'student-001',
        'SEC_ENROLL#year-001#',
        'begins_with',
        'isActive = :isActive AND tenantId = :tenantId',
        { ':isActive': true, ':tenantId': mockContext.tenantId },
        undefined,
        100,
      );
    });

    it('R4B-11 portal contract: meetings, the first meeting\'s period and the room, keeping roomNumber', async () => {
      const P1 = '11111111-1111-4111-8111-111111111111';
      const P2 = '22222222-2222-4222-8222-222222222222';
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockEnrollment({ sectionId: 'section-001' }), makeMockEnrollment({ sectionId: 'section-002' }), makeMockEnrollment({ sectionId: 'section-003' })],
        hasMore: false,
      });
      mockDynamoDBClient.getItem.mockImplementation(async (_c: unknown, _t: unknown, key: string) => {
        if (key.endsWith('section-001')) return makeMockSection({ sectionId: 'section-001', locationRoomNumber: 'Lab 2', meetings: [{ dayOfWeek: 1, classPeriodId: P2 }, { dayOfWeek: 3, classPeriodId: P1 }] });
        if (key.endsWith('section-002')) return makeMockSection({ sectionId: 'section-002', roomNumber: '101', meetings: [], classPeriodId: P1 });
        return null;
      });
      mockSectionRules.schoolDays.mockClear();

      const [timetabled, legacy, missing] = await service.getStudentSections('student-001', 'year-001', mockContext);

      expect(timetabled).toMatchObject({ room: 'Lab 2', roomNumber: 'Lab 2', periodId: P2, meetings: [{ dayOfWeek: 1, classPeriodId: P2 }, { dayOfWeek: 3, classPeriodId: P1 }] });
      expect(legacy).toMatchObject({ room: '101', roomNumber: '101', periodId: P1 });
      expect(legacy.meetings).toEqual([0, 1, 2, 3, 4, 5].map((dayOfWeek) => ({ dayOfWeek, classPeriodId: P1 })));
      expect(missing.meetings).toBeUndefined();
      expect(missing.periodId).toBeUndefined();
      expect(mockSectionRules.schoolDays).toHaveBeenCalledTimes(1);
    });

    describe('school binding (CORE-1.B06)', () => {

      it('a student of another school is a 404 and no section enrollment is read', async () => {
        mockDynamoDBClient.getItem.mockResolvedValueOnce({ studentId: 'student-001', primarySchoolId: 'school-elsewhere' });
        const write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
        try {
          await expect(
            service.getStudentSections('student-001', 'year-001', { ...mockContext, role: 'User' }, 'school-001'),
          ).rejects.toThrow(/not found/);
          expect(mockDynamoDBClient.queryGSI).not.toHaveBeenCalled();
        } finally {
          write.mockRestore();
        }
      });

      it('the student at the guard school reads normally', async () => {
        mockDynamoDBClient.getItem.mockResolvedValueOnce({ studentId: 'student-001', primarySchoolId: 'school-001' });
        mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
        await expect(
          service.getStudentSections('student-001', 'year-001', { ...mockContext, role: 'User' }, 'school-001'),
        ).resolves.toEqual([]);
        expect(mockDynamoDBClient.queryGSI).toHaveBeenCalled();
      });
    });
  });
  describe('enrollStudents (ACAD-3.B02)', () => {
    it('enrolls each student on its own and reports every refusal with its code', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(makeMockSection());
      const spy = jest.spyOn(service, 'enrollStudent')
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new ConflictException({ code: 'SECTION_COURSE_ALREADY_TAKEN', message: 'In 9B already', meta: { sectionId: 's2' } }))
        .mockRejectedValueOnce(new Error('boom'));
      const out = await service.enrollStudents('section-001', 'school-001', ['a', 'b', 'a', 'c'], mockContext);
      expect(spy).toHaveBeenCalledTimes(3);
      expect(out.results).toEqual([
        { studentId: 'a', status: 'enrolled' },
        { studentId: 'b', status: 'refused', code: 'SECTION_COURSE_ALREADY_TAKEN', message: 'In 9B already' },
        { studentId: 'c', status: 'refused', code: 'ENROLL_FAILED', message: 'The student could not be enrolled; try again.' },
      ]);
    });

    it('refuses the whole batch for a missing or out-of-scope classroom before enrolling anyone', async () => {
      const spy = jest.spyOn(service, 'enrollStudent');
      mockDynamoDBClient.getItem.mockResolvedValueOnce(null);
      await expect(service.enrollStudents('section-001', 'school-001', ['a'], mockContext)).rejects.toMatchObject({ response: { code: 'SECTION_NOT_FOUND' } });
      mockDynamoDBClient.getItem.mockResolvedValueOnce(makeMockSection());
      mockDataScopeService.isSectionInScope.mockReturnValueOnce(false);
      await expect(service.enrollStudents('section-001', 'school-001', ['a'], mockContext)).rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
      expect(spy).not.toHaveBeenCalled();
    });
  });
  describe('moveStudent (ACAD-3.B03)', () => {
    const to = () => ({ ...makeMockSection(), sectionId: 'section-002', sectionNumber: '002', entityKey: 'SECTION#school-001#section-002' });
    const reads = (target: object | null, enrollment: object | null = makeMockEnrollment()) => {
      mockDynamoDBClient.getItem.mockReset();
      mockDynamoDBClient.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => {
        if (key === 'SECTION#school-001#section-001') return makeMockSection();
        if (key === 'SECTION#school-001#section-002') return target;
        return enrollment;
      });
    };

    it('ends here, begins there, moves both counters and audits, in one transaction', async () => {
      reads(to());
      const out = await service.moveStudent('section-001', 'school-001', 'student-001', { toSectionId: 'section-002', reason: 'Timetable', effectiveDate: '2026-11-03' }, mockContext);
      expect(out).toEqual({ studentId: 'student-001', fromSectionId: 'section-001', toSectionId: 'section-002', effectiveDate: '2026-11-03' });
      const items = mockDynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items).toHaveLength(5);
      expect(items[0].Update.ExpressionAttributeValues).toMatchObject({ ':dropReason': 'moved', ':endDate': '2026-11-03' });
      expect(items[1].Update.Key.entityKey).toBe('SECTION#school-001#section-001');
      expect(items[2].Put.Item).toMatchObject({ entityKey: 'SEC_ENROLL#school-001#section-002#student-001', isActive: true, beginDate: '2026-11-03', studentName: 'John Doe' });
      expect(items[3].Update).toMatchObject({ Key: { entityKey: 'SECTION#school-001#section-002' }, ConditionExpression: 'currentEnrollment < maxEnrollment AND isActive = :true' });
      expect(items[4].Put.Item).toMatchObject({ action: 'SECTION_STUDENT_MOVED', before: { sectionId: 'section-001' }, after: { sectionId: 'section-002' }, reason: 'Timetable' });
    });

    it('refuses another course, a full or inactive target, the same classroom and a student not here, before writing', async () => {
      reads({ ...to(), courseId: 'course-009' });
      await expect(service.moveStudent('section-001', 'school-001', 'student-001', { toSectionId: 'section-002' }, mockContext))
        .rejects.toMatchObject({ response: { code: 'SECTION_MOVE_DIFFERENT_COURSE' } });
      reads({ ...to(), currentEnrollment: 30 });
      await expect(service.moveStudent('section-001', 'school-001', 'student-001', { toSectionId: 'section-002' }, mockContext))
        .rejects.toMatchObject({ response: { code: 'SECTION_AT_CAPACITY' } });
      reads({ ...to(), isActive: false });
      await expect(service.moveStudent('section-001', 'school-001', 'student-001', { toSectionId: 'section-002' }, mockContext))
        .rejects.toMatchObject({ response: { code: 'SECTION_INACTIVE' } });
      await expect(service.moveStudent('section-001', 'school-001', 'student-001', { toSectionId: 'section-001' }, mockContext))
        .rejects.toMatchObject({ response: { code: 'SECTION_MOVE_SAME_SECTION' } });
      reads(to(), null);
      await expect(service.moveStudent('section-001', 'school-001', 'student-001', { toSectionId: 'section-002' }, mockContext))
        .rejects.toMatchObject({ response: { code: 'SECTION_STUDENT_NOT_ENROLLED' } });
      expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('maps a cancelled leg to its code', async () => {
      reads(to());
      mockDynamoDBClient.transactWrite.mockRejectedValueOnce(Object.assign(new Error('x'), {
        name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      }));
      await expect(service.moveStudent('section-001', 'school-001', 'student-001', { toSectionId: 'section-002' }, mockContext))
        .rejects.toMatchObject({ status: 409, response: { code: 'SECTION_STUDENT_ALREADY_ENROLLED' } });
    });
  });
  describe('eligibleStudents (ACAD-3.B07)', () => {
    const enrollmentRow = (studentId: string, gradeLevel: string, status = 'enrolled', studentName = studentId) => ({ studentId, gradeLevel, status, studentName });
    const setup = (sections: object[], rosters: Record<string, string[]>) => {
      mockDynamoDBClient.getItem.mockReset();
      mockDynamoDBClient.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) =>
        key.startsWith('SECTION#') ? makeMockSection({ classPeriodId: 'p1' }) : { courseId: 'course-001', gradeLevels: ['9', '10'] });
      mockSectionRules.yearSections.mockResolvedValue(sections);
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c: unknown, _i: string, _pk: string, sk: string) => {
        if (sk.startsWith('ENROLLMENT#')) {
          return { items: [enrollmentRow('here', '9'), enrollmentRow('ready', '9', 'enrolled', 'Bina'), enrollmentRow('twice', '10'),
            enrollmentRow('busy', '9'), enrollmentRow('left', '9', 'withdrawn'), enrollmentRow('young', '5')], hasMore: false };
        }
        const id = sk.split('#')[1];
        return { items: (rosters[id] ?? []).map((studentId) => ({ studentId, isActive: true })), hasMore: false };
      });
      mockDynamoDBClient.batchGetItems.mockResolvedValue([{ entityKey: 'STUDENT#ready', studentNumber: 'S-7' }]);
    };

    it('lists the year\'s students in the course grades who are not here, with the enroll\'s own reasons', async () => {
      setup([
        { ...makeMockSection(), sectionId: 'other-same-course' },
        { ...makeMockSection(), sectionId: 'other-course', courseId: 'course-009', meetings: [{ dayOfWeek: 2, classPeriodId: 'p1' }] },
        { ...makeMockSection(), sectionId: 'unrelated', courseId: 'course-008', meetings: [{ dayOfWeek: 2, classPeriodId: 'p2' }] },
      ], { 'section-001': ['here'], 'other-same-course': ['twice'], 'other-course': ['busy'], unrelated: ['ready'] });
      const out = await service.eligibleStudents('section-001', 'school-001', undefined, mockContext);
      expect(out.courseGrades).toEqual(['9', '10']);
      expect(Object.fromEntries(out.items.map((i) => [i.studentId, [i.eligible, i.reason, i.meta?.sectionId]]))).toEqual({
        ready: [true, undefined, undefined],
        twice: [false, 'SECTION_COURSE_ALREADY_TAKEN', 'other-same-course'],
        busy: [false, 'SECTION_STUDENT_CLASH', 'other-course'],
        left: [false, 'STUDENT_NOT_ENROLLED_FOR_YEAR', undefined],
      });
      expect(out.total).toBe(4);
      expect(mockDynamoDBClient.queryGSI.mock.calls.map((c) => c[3])).not.toContain('SEC_ENROLL#unrelated#');
    });

    it('searches by name or student number', async () => {
      setup([], {});
      expect((await service.eligibleStudents('section-001', 'school-001', 's-7', mockContext)).items.map((i) => i.studentId)).toEqual(['ready']);
      expect((await service.eligibleStudents('section-001', 'school-001', 'bin', mockContext)).items.map((i) => i.studentId)).toEqual(['ready']);
    });

    it('leaves out students outside the caller\'s scope', async () => {
      setup([], {});
      mockDataScopeService.isStudentInScope.mockImplementation((_s: unknown, id: string) => id === 'busy');
      const out = await service.eligibleStudents('section-001', 'school-001', undefined, mockContext);
      expect(out.items.map((i) => i.studentId)).toEqual(['busy']);
      mockDataScopeService.isStudentInScope.mockReturnValue(true);
    });
  });
  describe('gradeMismatchReport (ACAD-3.B08)', () => {
    it('reports, per classroom, the students whose current grade is outside the course grades', async () => {
      mockDynamoDBClient.queryGSI.mockReset();
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c: unknown, _i: string, _pk: string, sk: string, _op: string, filter: string) => {
        if (sk === 'SECTION#') {
          expect(filter).toContain('academicYearId = :y');
          return { items: [
            { ...makeMockSection(), sectionId: 'ecd', courseId: 'c-ecd', sectionName: 'ECD Rose' },
            { ...makeMockSection(), sectionId: 'nine', courseId: 'c-9' },
            { ...makeMockSection(), sectionId: 'open', courseId: 'c-any' },
          ], hasMore: false };
        }
        const id = sk.split('#')[1];
        const rosters: Record<string, object[]> = {
          ecd: [{ studentId: 'g12', studentName: 'Big', currentGradeLevel: 'NUR' }, { studentId: 'small', currentGradeLevel: 'ECD' }],
          nine: [{ studentId: 'nograde', studentName: 'None' }, { studentId: 'ok', currentGradeLevel: '9' }],
        };
        return { items: rosters[id] ?? [], hasMore: false };
      });
      mockDynamoDBClient.batchGetItems.mockReset();
      mockDynamoDBClient.batchGetItems
        .mockResolvedValueOnce([{ courseId: 'c-ecd', gradeLevels: ['ECD'] }, { courseId: 'c-9', gradeLevels: ['9'] }, { courseId: 'c-any', gradeLevels: [] }])
        .mockResolvedValueOnce([{ entityKey: 'STUDENT#g12', currentGradeLevel: '12', studentNumber: 'S-12' }]);

      const out = await service.gradeMismatchReport('school-001', 'year-001', mockContext);
      expect(out).toMatchObject({ sectionsChecked: 2, studentsChecked: 4, mismatchCount: 2 });
      expect(out.sections).toEqual([
        expect.objectContaining({ sectionId: 'ecd', sectionName: 'ECD Rose', courseGrades: ['ECD'], students: [{ studentId: 'g12', studentName: 'Big', studentNumber: 'S-12', gradeLevel: '12' }] }),
        expect.objectContaining({ sectionId: 'nine', students: [{ studentId: 'nograde', studentName: 'None', studentNumber: undefined, gradeLevel: undefined }] }),
      ]);
    });
  });

  describe('correctBeginDate', () => {
    const identity = {
      getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
      getAcademicYear: jest.fn().mockResolvedValue({ startDate: '2024-04-01', endDate: '2025-03-31' }),
    };
    const correct = () => service.correctBeginDate('section-001', 'school-001', 'student-001', '2025-02-01', mockContext);
    const attendance = (items: object[]) => mockDynamoDBClient.queryGSI.mockImplementation(async (_c, _i, _pk, prefix: string) => ({
      items: prefix.startsWith('SEC_ATTEND') ? items : [], hasMore: false,
    }));

    beforeEach(() => {
      (service as unknown as { identityClient: unknown }).identityClient = identity;
      mockDynamoDBClient.getItem.mockReset();
      mockDynamoDBClient.getItem
        .mockResolvedValueOnce(makeMockSection())
        .mockResolvedValueOnce(makeMockEnrollment())
        .mockResolvedValueOnce({ entryDate: '2024-04-01' });
    });
    afterEach(() => { mockDynamoDBClient.queryGSI.mockReset(); });

    it('writes the new day', async () => {
      attendance([]);
      await expect(correct()).resolves.toMatchObject({ beginDate: '2025-02-01' });
      expect(JSON.stringify(mockDynamoDBClient.transactWrite.mock.calls[0])).toContain('":begin":"2025-02-01"');
    });

    it('refuses, and writes nothing, when attendance exists before the new day', async () => {
      attendance([{ sectionId: 'section-001', date: '2025-01-20' }]);
      await expect(correct()).rejects.toMatchObject({ response: { code: 'SECTION_BEGIN_DATE_HAS_RECORDS' } });
      expect(mockDynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });
  });

});
