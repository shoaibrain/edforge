/**
 * Grades Service Unit Tests
 *
 * Tests assignment grade recording, bulk recording, grade calculation,
 * finalization, and retrieval.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { GradesService } from './grades.service';
import { GradingPolicyService } from './grading-policy.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { Grade, AssignmentGrade } from '../common/entities/grade.entity';
import { GradingPolicyEntity } from '../common/entities/grading-policy.entity';
import { RequestContext } from '../common/entities/base.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';

// ============================================
// Mocks
// ============================================

const mockDynamoDBClient = {
  getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
  getItem: jest.fn(),
  putItem: jest.fn(),
  updateItem: jest.fn(),
  queryGSI: jest.fn().mockResolvedValue({ items: [] }),
};

const mockEventsService = {
  publishEvent: jest.fn().mockResolvedValue(undefined),
  publishGradeRecorded: jest.fn().mockResolvedValue(undefined),
  publishGradeBulkRecorded: jest.fn().mockResolvedValue(undefined),
  publishGradeFinalized: jest.fn().mockResolvedValue(undefined),
  publishGradeBulkFinalized: jest.fn().mockResolvedValue(undefined),
};

const mockGradingPolicyService = {
  getDefaultPolicyEntity: jest.fn(),
  getEffectiveGradeScale: jest.fn(),
};

const mockDataScopeService = {
  resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-001' }),
  isStudentInScope: jest.fn().mockReturnValue(true),
  checkStudentInScope: jest.fn().mockResolvedValue(true),
  isSectionInScope: jest.fn().mockReturnValue(true),
  filterByStudentScope: jest.fn().mockImplementation((_scope, items) => items),
};

// ============================================
// Fixtures
// ============================================

const mockContext: RequestContext = {
  userId: 'teacher-001',
  tenantId: 'tenant-001',
  email: 'teacher@school.edu',
  role: 'Teacher',
  jwtToken: 'mock-jwt-token',
};

const mockPolicy: GradingPolicyEntity = {
  tenantId: 'tenant-001',
  entityKey: 'GRADEPOLICY#school-001#policy-001',
  entityType: 'GRADEPOLICY',
  policyId: 'policy-001',
  schoolId: 'school-001',
  policyName: 'Standard',
  gpaScale: '4.0',
  letterGrades: [
    { letter: 'A', minPercentage: 90, maxPercentage: 100, gpaPoints: 4.0, isPassing: true },
    { letter: 'B', minPercentage: 80, maxPercentage: 89, gpaPoints: 3.0, isPassing: true },
    { letter: 'C', minPercentage: 70, maxPercentage: 79, gpaPoints: 2.0, isPassing: true },
    { letter: 'D', minPercentage: 60, maxPercentage: 69, gpaPoints: 1.0, isPassing: true },
    { letter: 'F', minPercentage: 0, maxPercentage: 59, gpaPoints: 0.0, isPassing: false },
  ],
  categoryWeights: [
    { categoryId: 'hw', categoryName: 'Homework', weight: 30 },
    { categoryId: 'test', categoryName: 'Tests', weight: 70 },
  ],
  roundingRule: 'nearest',
  minimumPassingGrade: 60,
  isDefault: true,
  isActive: true,
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
  createdBy: 'admin-001',
  updatedBy: 'admin-001',
  version: 1,
  gsi1pk: 'TENANT#tenant-001#SCHOOL#school-001',
  gsi1sk: 'GRADEPOLICY#STANDARD',
};

function makeMockGrade(overrides: Partial<Grade> = {}): Grade {
  return {
    tenantId: 'tenant-001',
    entityKey: 'GRADE#student-001#course-001#term-Q1',
    entityType: 'GRADE',
    gradeId: 'grade-001',
    studentId: 'student-001',
    schoolId: 'school-001',
    courseId: 'course-001',
    teacherId: 'teacher-001',
    academicYearId: 'year-001',
    termId: 'term-Q1',
    numericGrade: 85,
    letterGrade: 'B',
    gpaPoints: 3.0,
    assignments: [],
    categoryGrades: [],
    isFinal: false,
    isPassing: true,
    createdAt: '2025-01-15T00:00:00.000Z',
    updatedAt: '2025-01-15T00:00:00.000Z',
    createdBy: 'teacher-001',
    updatedBy: 'teacher-001',
    version: 1,
    gsi1pk: 'TENANT#tenant-001#SCHOOL#school-001',
    gsi1sk: 'GRADE#course-001#term-Q1',
    gsi2pk: 'student-001',
    gsi2sk: 'GRADE#year-001#term-Q1',
    ...overrides,
  };
}

const baseRecordDto = {
  studentId: 'student-001',
  schoolId: 'school-001',
  courseId: 'course-001',
  termId: 'term-Q1',
  academicYearId: 'year-001',
  teacherId: 'teacher-001',
  assignment: {
    assignmentName: 'Homework 1',
    assignmentType: 'homework' as const,
    categoryId: 'hw',
    possiblePoints: 100,
    earnedPoints: 90,
  },
};

// ============================================
// Tests
// ============================================

describe('GradesService', () => {
  let service: GradesService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GradesService,
        { provide: DynamoDBClientService, useValue: mockDynamoDBClient },
        { provide: AcademicsEventsService, useValue: mockEventsService },
        { provide: GradingPolicyService, useValue: mockGradingPolicyService },
        { provide: DataScopeService, useValue: mockDataScopeService },
        { provide: AcademicAuditService, useFactory: () => new AcademicAuditService(mockDynamoDBClient as never) },
      ],
    }).compile();

    service = module.get<GradesService>(GradesService);
  });

  // ------------------------------------------
  // recordAssignmentGrade - new Grade doc
  // ------------------------------------------
  describe('recordAssignmentGrade (new)', () => {
    beforeEach(() => {
      mockDynamoDBClient.getItem.mockResolvedValue(null); // no existing grade
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      mockGradingPolicyService.getDefaultPolicyEntity.mockResolvedValue(mockPolicy);
    });

    it('should create a new grade document with one assignment', async () => {
      const result = await service.recordAssignmentGrade(baseRecordDto, mockContext);

      expect(result).toBeDefined();
      expect(result.studentId).toBe('student-001');
      expect(result.courseId).toBe('course-001');
      expect(result.assignments).toHaveLength(1);
      expect(result.assignments![0].assignmentName).toBe('Homework 1');
      expect(result.assignments![0].earnedPoints).toBe(90);
      expect(result.isFinal).toBe(false);
      expect(mockDynamoDBClient.putItem).toHaveBeenCalledTimes(1);
    });

    it('should calculate numeric grade from assignment', async () => {
      const result = await service.recordAssignmentGrade(baseRecordDto, mockContext);

      // 90/100 = 90% → should be A with 4.0 GPA
      expect(result.numericGrade).toBeDefined();
      expect(result.assignments![0].percentage).toBe(90);
    });

    it('should throw BadRequestException if earned > possible (non-extra-credit)', async () => {
      await expect(
        service.recordAssignmentGrade(
          {
            ...baseRecordDto,
            assignment: {
              ...baseRecordDto.assignment,
              earnedPoints: 110,
              possiblePoints: 100,
            },
          },
          mockContext,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('should allow earned > possible for extra credit assignments', async () => {
      const result = await service.recordAssignmentGrade(
        {
          ...baseRecordDto,
          assignment: {
            ...baseRecordDto.assignment,
            earnedPoints: 110,
            possiblePoints: 100,
            isExtraCredit: true,
          },
        },
        mockContext,
      );

      expect(result).toBeDefined();
      expect(result.assignments![0].earnedPoints).toBe(110);
    });

    it('should publish GradeRecorded event', async () => {
      await service.recordAssignmentGrade(baseRecordDto, mockContext);

      expect(mockEventsService.publishGradeRecorded).toHaveBeenCalledWith(
        'tenant-001',
        'student-001',
        'course-001',
        'school-001',
        'term-Q1',
        expect.any(String),
      );
    });
  });

  // ------------------------------------------
  // recordAssignmentGrade - update existing
  // ------------------------------------------
  describe('recordAssignmentGrade (update existing)', () => {
    beforeEach(() => {
      mockDynamoDBClient.getItem
        .mockResolvedValueOnce(
          makeMockGrade({
            assignments: [
              {
                assignmentId: 'asgn-001',
                assignmentName: 'Homework 1',
                assignmentType: 'homework',
                categoryId: 'hw',
                possiblePoints: 100,
                earnedPoints: 80,
                percentage: 80,
                gradedAt: '2025-01-10T00:00:00.000Z',
                gradedBy: 'teacher-001',
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          makeMockGrade({
            assignments: [
              {
                assignmentId: 'asgn-001',
                assignmentName: 'Homework 1',
                assignmentType: 'homework',
                categoryId: 'hw',
                possiblePoints: 100,
                earnedPoints: 80,
                percentage: 80,
                gradedAt: '2025-01-10T00:00:00.000Z',
                gradedBy: 'teacher-001',
              },
              {
                assignmentId: 'asgn-002',
                assignmentName: 'Homework 2',
                assignmentType: 'homework',
                categoryId: 'hw',
                possiblePoints: 50,
                earnedPoints: 45,
                percentage: 90,
                gradedAt: '2025-01-15T00:00:00.000Z',
                gradedBy: 'teacher-001',
              },
            ],
          }),
        );
      mockDynamoDBClient.updateItem.mockResolvedValue(undefined);
      mockGradingPolicyService.getDefaultPolicyEntity.mockResolvedValue(mockPolicy);
    });

    it('should add a second assignment to existing grade document', async () => {
      const result = await service.recordAssignmentGrade(
        {
          ...baseRecordDto,
          assignment: {
            assignmentName: 'Homework 2',
            assignmentType: 'homework',
            categoryId: 'hw',
            possiblePoints: 50,
            earnedPoints: 45,
          },
        },
        mockContext,
      );

      expect(result).toBeDefined();
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
    });

    it('a later mark by another teacher leaves the grade row\'s original teacher alone (#1736)', async () => {
      await service.recordAssignmentGrade(
        {
          ...baseRecordDto,
          teacherId: 'teacher-new',
          assignment: { assignmentName: 'Homework 2', assignmentType: 'homework', categoryId: 'hw', possiblePoints: 50, earnedPoints: 45 },
        },
        mockContext,
      );
      const written = JSON.stringify(mockDynamoDBClient.updateItem.mock.calls);
      expect(written).not.toContain('teacherId');
      expect(written).not.toContain('teacher-new');
    });

    it('should throw ConflictException if grade is finalized', async () => {
      mockDynamoDBClient.getItem.mockReset();
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockGrade({ isFinal: true }));

      await expect(
        service.recordAssignmentGrade(baseRecordDto, mockContext),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ------------------------------------------
  // recordBulkGrades
  // ------------------------------------------
  describe('recordBulkGrades', () => {
    // #1532 — a named classroom must exist, teach the course, and seat the student.
    const classroomRows = (key: string) =>
      key.startsWith('SECTION#') ? { schoolId: 'school-001', courseId: 'course-001' }
        : key.startsWith('SEC_ENROLL#') ? { entityKey: key }
          : null;

    beforeEach(() => {
      mockDynamoDBClient.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => classroomRows(key));
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      mockGradingPolicyService.getDefaultPolicyEntity.mockResolvedValue(mockPolicy);
    });

    it('should record grades for multiple students', async () => {
      const result = await service.recordBulkGrades(
        {
          schoolId: 'school-001',
          sectionId: 'section-001',
          courseId: 'course-001',
          termId: 'term-Q1',
          academicYearId: 'year-001',
          teacherId: 'teacher-001',
          assignment: {
            assignmentName: 'Quiz 1',
            assignmentType: 'quiz',
            categoryId: 'test',
            possiblePoints: 20,
          },
          grades: [
            { studentId: 'student-001', earnedPoints: 18 },
            { studentId: 'student-002', earnedPoints: 15 },
            { studentId: 'student-003', earnedPoints: 20 },
          ],
        },
        mockContext,
      );

      expect(result.recorded).toBe(3);
      expect(result.errors).toHaveLength(0);
    });

    it('should report errors for individual failures without stopping', async () => {
      // First student succeeds, second throws (already finalized)
      mockDynamoDBClient.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) =>
        key.startsWith('GRADE#student-002#') ? makeMockGrade({ isFinal: true, studentId: 'student-002' }) : classroomRows(key));

      const result = await service.recordBulkGrades(
        {
          schoolId: 'school-001',
          sectionId: 'section-001',
          courseId: 'course-001',
          termId: 'term-Q1',
          academicYearId: 'year-001',
          teacherId: 'teacher-001',
          assignment: {
            assignmentName: 'Quiz 1',
            assignmentType: 'quiz',
            possiblePoints: 20,
          },
          grades: [
            { studentId: 'student-001', earnedPoints: 18 },
            { studentId: 'student-002', earnedPoints: 15 },
          ],
        },
        mockContext,
      );

      expect(result.recorded).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].studentId).toBe('student-002');
    });
  });

  // ------------------------------------------
  // getGrade
  // ------------------------------------------
  describe('getGrade', () => {
    it('should return a grade document', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockGrade());

      const result = await service.getGrade('student-001', 'course-001', 'term-Q1', mockContext);

      expect(result.studentId).toBe('student-001');
      expect(result.courseId).toBe('course-001');
    });

    it('should throw NotFoundException if grade does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(
        service.getGrade('student-001', 'course-001', 'term-Q1', mockContext),
      ).rejects.toThrow(NotFoundException);
    });

    it('is a 404 when the student is out of the caller\'s scope (CORE-2.B02a: checkStudentInScope, which checks the student\'s school)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockGrade({ schoolId: 'school-001' }));
      mockDataScopeService.checkStudentInScope.mockResolvedValueOnce(false);

      await expect(service.getGrade('student-001', 'course-001', 'term-Q1', mockContext)).rejects.toThrow(NotFoundException);
      expect(mockDataScopeService.checkStudentInScope).toHaveBeenCalledWith(expect.anything(), 'student-001', mockContext);
    });
  });

  describe('getStudentGrades — scope (CORE-2.B02a)', () => {
    it('returns [] when the student is out of the caller\'s scope', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [makeMockGrade({ schoolId: 'school-001' })], hasMore: false });
      mockDataScopeService.checkStudentInScope.mockResolvedValueOnce(false);

      await expect(service.getStudentGrades('student-001', 'year-001', mockContext, undefined, 'school-001')).resolves.toEqual([]);
      expect(mockDataScopeService.checkStudentInScope).toHaveBeenCalledWith(expect.anything(), 'student-001', mockContext);
    });
  });

  // ------------------------------------------
  // getSectionGrades
  // ------------------------------------------
  describe('getSectionGrades', () => {
    it('reads beyond an empty filtered page and applies both filters on every query', async () => {
      const startKey = { entityKey: 'GRADE#previous' };
      mockDynamoDBClient.queryGSI
        .mockResolvedValueOnce({ items: [], lastEvaluatedKey: Buffer.from(JSON.stringify(startKey)).toString('base64') })
        .mockResolvedValueOnce({ items: [makeMockGrade({ studentId: 'late-student' })] });

      const result = await service.getSectionGrades('section-001', 'school-001', mockContext, 'term-Q1');
      expect(result.map(grade => grade.studentId)).toEqual(['late-student']);
      for (const call of mockDynamoDBClient.queryGSI.mock.calls) {
        expect(call[5]).toBe('sectionId = :section AND termId = :term');
        expect(call[6]).toEqual({ ':section': 'section-001', ':term': 'term-Q1' });
      }
      expect(mockDynamoDBClient.queryGSI.mock.calls[1][10]).toEqual(startKey);
    });

    it('does not finalize any grades if a later read fails', async () => {
      mockDynamoDBClient.queryGSI
        .mockResolvedValueOnce({ items: [makeMockGrade()], lastEvaluatedKey: Buffer.from('{"entityKey":"next"}').toString('base64') })
        .mockRejectedValueOnce(new Error('read interrupted'));
      await expect(service.bulkFinalizeGrades('section-001', 'term-Q1', 'school-001', mockContext))
        .rejects.toThrow('read interrupted');
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
      expect(mockEventsService.publishGradeBulkFinalized).not.toHaveBeenCalled();
    });

    it('keeps out-of-scope sections empty in both response formats', async () => {
      mockDataScopeService.isSectionInScope.mockReturnValueOnce(false).mockReturnValueOnce(false);
      await expect(service.getSectionGrades('other', 'school-001', mockContext)).resolves.toEqual([]);
      await expect(service.listSectionGrades('other', 'school-001', mockContext, undefined, { limit: 1 }))
        .resolves.toEqual({ items: [], hasMore: false });
      expect(mockDynamoDBClient.queryGSI).not.toHaveBeenCalled();
    });
  });

  describe('getGradeOverview', () => {
    const bands = [
      { letter: 'A' as const, minPercentage: 80, maxPercentage: 100, gpaPoints: 4, isPassing: true },
      { letter: 'D+' as const, minPercentage: 35, maxPercentage: 79.99, gpaPoints: 2, isPassing: true },
      { letter: 'E' as const, minPercentage: 0, maxPercentage: 34.99, gpaPoints: 0, isPassing: false },
      { letter: 'NG' as const, minPercentage: 0, maxPercentage: 0, gpaPoints: 0, isPassing: false, isTerminalFail: true },
    ];
    const scale = { letterGrades: bands, minimumPassingGrade: 35, roundingRule: 'nearest' };
    const mark: AssignmentGrade = {
      assignmentId: 'assignment', assignmentName: 'Quiz', assignmentType: 'quiz',
      possiblePoints: 100, earnedPoints: 45, assessmentCategory: 'formative',
    };

    beforeEach(() => mockGradingPolicyService.getEffectiveGradeScale.mockResolvedValue(scale));

    function schoolRead(grades: Grade[]) {
      mockDynamoDBClient.queryGSI
        .mockResolvedValueOnce({ items: grades })
        .mockResolvedValueOnce({ items: [{ sectionId: 'section-001', academicYearId: 'year-001', courseId: 'course-001', courseName: 'Mathematics' }] });
    }

    it('counts unique students across repeated term records and all courses, excluding blanks and excused marks', async () => {
      schoolRead([
        makeMockGrade({ studentId: 'learner-a', numericGrade: 45, gpaPoints: 2, assignments: [mark], sectionId: 'section-001' }),
        makeMockGrade({ studentId: 'learner-a', numericGrade: 65, gpaPoints: 4, assignments: [{ ...mark, earnedPoints: 65 }], termId: 'other-term' }),
        makeMockGrade({ studentId: 'learner-a', numericGrade: 85, gpaPoints: 4, assignments: [{ ...mark, earnedPoints: 85 }], courseId: 'course-002' }),
        makeMockGrade({ studentId: 'learner-b', numericGrade: 0, gpaPoints: 0, assignments: [{ ...mark, earnedPoints: undefined, isMissing: true }] }),
        makeMockGrade({ studentId: 'learner-b', numericGrade: 20, gpaPoints: 1, assignments: [{ ...mark, earnedPoints: 20 }], courseId: 'course-002' }),
        makeMockGrade({ studentId: 'blank', numericGrade: 0, gpaPoints: 0, assignments: [{ ...mark, earnedPoints: undefined }] }),
        makeMockGrade({ studentId: 'excused', numericGrade: 0, gpaPoints: 0, assignments: [{ ...mark, isExcused: true }] }),
      ]);

      const overview = await service.getGradeOverview('summary-school', 'year-001', mockContext);

      expect(overview).toMatchObject({
        totalStudentsGraded: 2, passRate: 50, atRiskCount: 1, averageGrade: 40, averageGpa: 2,
        totalSections: 1, sectionsWithGrades: 1,
        atRiskStudents: [{
          studentId: 'learner-b', courseId: 'course-001', courseName: 'Mathematics', numericGrade: 0, letterGrade: 'E',
          courses: [
            { courseId: 'course-001', numericGrade: 0, isPassing: false },
            { courseId: 'course-002', numericGrade: 20, isPassing: false },
          ],
        }],
        gradeDistribution: [
          { range: 'A (80-100)', count: 0 },
          { range: 'D+ (35-79.99)', count: 1 },
          { range: 'E (0-34.99)', count: 1 },
          { range: 'NG', count: 0 },
        ],
        gradingProgress: { totalAssignmentEntries: 6, gradedEntries: 5, ungradedStubs: 1 },
        assessmentBreakdown: { formative: { count: 5, avgScore: 43 } },
      });
      expect(overview.coursePerformance.find(course => course.courseId === 'course-001'))
        .toMatchObject({ studentCount: 2, avgGrade: 27.5, avgGpa: 1.5, passRate: 50 });
    });

    it('passes or fails a course on the average of its term records, not on one term', async () => {
      schoolRead([
        makeMockGrade({ studentId: 'recovered', numericGrade: 30, assignments: undefined, termId: 'term-1' }),
        makeMockGrade({ studentId: 'recovered', numericGrade: 80, assignments: undefined, termId: 'term-2' }),
        makeMockGrade({ studentId: 'struggling', numericGrade: 30, assignments: undefined, termId: 'term-1' }),
        makeMockGrade({ studentId: 'struggling', numericGrade: 38, assignments: undefined, termId: 'term-2' }),
      ]);

      const overview = await service.getGradeOverview('two-terms', 'year-001', mockContext);

      expect(overview).toMatchObject({
        totalStudentsGraded: 2, passRate: 50, atRiskCount: 1,
        atRiskStudents: [{
          studentId: 'struggling', numericGrade: 34, letterGrade: 'E',
          courses: [{ courseId: 'course-001', numericGrade: 34, letterGrade: 'E', isPassing: false }],
        }],
      });
      expect(overview.coursePerformance[0]).toMatchObject({ studentCount: 2, avgGrade: 44.5, passRate: 50 });
    });

    it('recomputes immediately after a policy change and keeps explicit terminal failures', async () => {
      const grades = [
        makeMockGrade({ studentId: 'boundary', numericGrade: 34.995, assignments: undefined }),
        makeMockGrade({ studentId: 'terminal', numericGrade: 85, letterGrade: 'NG', assignments: undefined }),
      ];
      schoolRead(grades);
      const first = await service.getGradeOverview('policy-edit', 'year-001', mockContext);
      expect(first.passRate).toBe(50);
      expect(first.atRiskStudents.map(student => student.letterGrade)).toEqual(['NG']);
      expect(first.gradeDistribution.find(bucket => bucket.range === 'NG')?.count).toBe(1);

      mockGradingPolicyService.getEffectiveGradeScale.mockResolvedValue({ ...scale, minimumPassingGrade: 40 });
      schoolRead(grades);
      const changed = await service.getGradeOverview('policy-edit', 'year-001', mockContext);
      expect(changed.passRate).toBe(0);
      expect(changed.atRiskStudents.map(student => student.studentId)).toEqual(['boundary', 'terminal']);
    });

    it('fails an interrupted overview read without caching a partial result', async () => {
      const startKey = { entityKey: 'GRADE#next' };
      const first = makeMockGrade({ studentId: 'first', numericGrade: 40, assignments: undefined });
      const second = makeMockGrade({ studentId: 'second', numericGrade: 20, assignments: undefined });
      const page = { items: [first], lastEvaluatedKey: Buffer.from(JSON.stringify(startKey)).toString('base64') };
      mockDynamoDBClient.queryGSI.mockResolvedValueOnce(page).mockRejectedValueOnce(new Error('read interrupted'));

      await expect(service.getGradeOverview('interrupted-school', 'year-001', mockContext, 'term-Q1')).rejects.toThrow('read interrupted');

      mockDynamoDBClient.queryGSI
        .mockResolvedValueOnce(page)
        .mockResolvedValueOnce({ items: [second] })
        .mockResolvedValueOnce({ items: [] });
      const overview = await service.getGradeOverview('interrupted-school', 'year-001', mockContext, 'term-Q1');
      expect(overview).toMatchObject({ totalStudentsGraded: 2, averageGrade: 30, atRiskCount: 1 });
      expect(mockDynamoDBClient.queryGSI.mock.calls[3][10]).toEqual(startKey);
    });

    it.each(['on', 'enforce'])('shows pre-primary marks without judging them when acadPrePrimaryUnjudged is %s (POL-A3 default)', async (mode) => {
      const grades = [
        makeMockGrade({ studentId: 'kg-learner', numericGrade: 10, assignments: undefined, courseId: 'course-kg' }),
        makeMockGrade({ studentId: 'grade-one', numericGrade: 50, assignments: undefined }),
      ];
      schoolRead(grades);
      const judged = await service.getGradeOverview('pre-primary', 'year-001', mockContext);
      expect(judged).toMatchObject({ passRate: 50, atRiskCount: 1 });

      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadPrePrimaryUnjudged: mode } });
      try {
        schoolRead(grades);
        mockDynamoDBClient.queryGSI.mockResolvedValueOnce({
          items: [{ courseId: 'course-kg', gradeLevels: ['LKG', 'UKG'] }, { courseId: 'course-001', gradeLevels: ['1'] }],
        });
        const overview = await service.getGradeOverview('pre-primary', 'year-001', mockContext);
        expect(overview).toMatchObject({ totalStudentsGraded: 2, averageGrade: 30, passRate: 100, atRiskCount: 0, atRiskStudents: [] });
        // #1795: nobody in an unjudged course is judged, so it has no pass rate.
        expect(overview.coursePerformance.find(course => course.courseId === 'course-kg')).toMatchObject({ studentCount: 1, avgGrade: 10, passRate: null });
      } finally {
        delete process.env.CORE_FLAGS_JSON;
      }
    });

    it('returns the configured buckets and null averages when scope contains only a placeholder (#1795)', async () => {
      const placeholder = makeMockGrade({ numericGrade: 0, assignments: [] });
      mockDataScopeService.filterByStudentScope.mockReturnValueOnce([placeholder]);
      schoolRead([placeholder, makeMockGrade({ numericGrade: 90, assignments: [mark] })]);

      const overview = await service.getGradeOverview('blank-school', 'year-001', mockContext);

      expect(overview).toMatchObject({
        totalStudentsGraded: 0, averageGrade: null, averageGpa: null, passRate: null, atRiskCount: 0,
        sectionsWithGrades: 0, coursePerformance: [], atRiskStudents: [],
      });
      expect(overview.gradeDistribution.map(bucket => bucket.count)).toEqual([0, 0, 0, 0]);
    });
  });

  // ------------------------------------------
  // finalizeGrade
  // ------------------------------------------
  describe('finalizeGrade', () => {
    it('should finalize a grade', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockGrade());
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockGrade({ isFinal: true }));

      const result = await service.finalizeGrade('student-001', 'course-001', 'term-Q1', mockContext, 'school-001');

      expect(result.isFinal).toBe(true);
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-001',
        'GRADE#student-001#course-001#term-Q1',
        expect.stringContaining('isFinal = :isFinal'),
        expect.objectContaining({ ':isFinal': true }),
        expect.stringContaining('version'),
      );
    });

    it('should throw NotFoundException if grade does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(
        service.finalizeGrade('student-001', 'course-001', 'term-Q1', mockContext, 'school-001'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ConflictException if already finalized', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockGrade({ isFinal: true }));

      await expect(
        service.finalizeGrade('student-001', 'course-001', 'term-Q1', mockContext, 'school-001'),
      ).rejects.toThrow(ConflictException);
    });

    it('should publish GradeFinalized event', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockGrade());
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockGrade({ isFinal: true }));

      await service.finalizeGrade('student-001', 'course-001', 'term-Q1', mockContext, 'school-001');

      expect(mockEventsService.publishGradeFinalized).toHaveBeenCalledWith(
        'tenant-001',
        'student-001',
        'course-001',
        'school-001',
        'term-Q1',
        expect.anything(),
        expect.anything(),
      );
    });
  });

  // ------------------------------------------
  // calculateGrade (unit tests for calculation engine)
  // ------------------------------------------
  describe('calculateGrade', () => {
    it('should return no grade (null) for empty assignments (#1795)', () => {
      const result = service.calculateGrade([], mockPolicy);

      expect(result.numericGrade).toBeNull();
      expect(result.isPassing).toBeNull();
      expect(result.categoryGrades).toHaveLength(0);
    });

    it('should calculate simple average when no policy', () => {
      const assignments: AssignmentGrade[] = [
        {
          assignmentId: 'a1', assignmentName: 'HW1', assignmentType: 'homework',
          possiblePoints: 100, earnedPoints: 80, percentage: 80,
        },
        {
          assignmentId: 'a2', assignmentName: 'HW2', assignmentType: 'homework',
          possiblePoints: 100, earnedPoints: 90, percentage: 90,
        },
      ];

      const result = service.calculateGrade(assignments, null);

      // (80 + 90) / 200 * 100 = 85
      expect(result.numericGrade).toBe(85);
    });

    it('should calculate weighted grade with category weights', () => {
      const assignments: AssignmentGrade[] = [
        {
          assignmentId: 'a1', assignmentName: 'HW1', assignmentType: 'homework',
          categoryId: 'hw', possiblePoints: 100, earnedPoints: 100, percentage: 100,
        },
        {
          assignmentId: 'a2', assignmentName: 'Test1', assignmentType: 'test',
          categoryId: 'test', possiblePoints: 100, earnedPoints: 80, percentage: 80,
        },
      ];

      const result = service.calculateGrade(assignments, mockPolicy);

      // hw: 100% * 30% = 30, test: 80% * 70% = 56, total = 86%
      expect(result.numericGrade).toBe(86);
      expect(result.letterGrade).toBe('B');
      expect(result.gpaPoints).toBe(3.0);
      expect(result.isPassing).toBe(true);
      expect(result.categoryGrades).toHaveLength(2);
    });

    it('should handle missing assignments (count as 0)', () => {
      const assignments: AssignmentGrade[] = [
        {
          assignmentId: 'a1', assignmentName: 'HW1', assignmentType: 'homework',
          categoryId: 'hw', possiblePoints: 100, earnedPoints: 100, percentage: 100,
        },
        {
          assignmentId: 'a2', assignmentName: 'HW2', assignmentType: 'homework',
          categoryId: 'hw', possiblePoints: 100, isMissing: true,
        },
      ];

      const result = service.calculateGrade(assignments, mockPolicy);

      // hw: 100/(100+100) = 50% * 30% = 15
      // No test category scores, so normalized
      expect(result.categoryGrades.find(c => c.categoryId === 'hw')?.percentage).toBe(50);
    });

    it('should exclude excused assignments from calculation', () => {
      const assignments: AssignmentGrade[] = [
        {
          assignmentId: 'a1', assignmentName: 'HW1', assignmentType: 'homework',
          categoryId: 'hw', possiblePoints: 100, earnedPoints: 90, percentage: 90,
        },
        {
          assignmentId: 'a2', assignmentName: 'HW2', assignmentType: 'homework',
          categoryId: 'hw', possiblePoints: 100, isExcused: true,
        },
      ];

      const result = service.calculateGrade(assignments, mockPolicy);

      // Only HW1 counts: 90/100 = 90%
      expect(result.categoryGrades.find(c => c.categoryId === 'hw')?.percentage).toBe(90);
    });
  });
});
