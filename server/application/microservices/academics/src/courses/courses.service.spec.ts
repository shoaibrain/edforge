/**
 * Courses Service Unit Tests
 *
 * Tests CRUD operations, validation logic, and event publishing
 * for the course catalog management service.
 */

import { AcademicAuditService } from '../common/services/academic-audit.service';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { CoursesService } from './courses.service';
import { StandardAlignmentService } from '../standards/standard-alignment.service';
import { CourseRulesService } from './course-rules.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { RequestContext } from '../common/entities/base.entity';
import { Course } from '../common/entities/course.entity';
import { CreateCourseDto, UpdateCourseDto } from '@aibrains/shared-types';

// ============================================
// Mocks
// ============================================

const mockDynamoDBClient = {
  queryGSIFilled: jest.fn(),
  getTableName: jest.fn().mockReturnValue('academics'),
  getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
  getItem: jest.fn(),
  putItem: jest.fn(),
  updateItem: jest.fn(),
  deleteItem: jest.fn(),
  query: jest.fn(),
  queryGSI: jest.fn(),
  countGSI: jest.fn().mockResolvedValue(0),
  batchGetItems: jest.fn(),
};

const mockAudit = { commit: jest.fn().mockResolvedValue('committed') };

const mockEventsService = {
  publishCourseCreated: jest.fn().mockResolvedValue(undefined),
  publishCourseUpdated: jest.fn().mockResolvedValue(undefined),
  publishCourseDeleted: jest.fn().mockResolvedValue(undefined),
};

const mockIdentityClient = {
  getSchool: jest.fn(),
  getCurrentAcademicYear: jest.fn(),
  getAcademicYears: jest.fn(),
};

// ============================================
// Fixtures
// ============================================

const mockSchool = {
  schoolId: 'school-001',
  enabledGradeLevels: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
};

const mockContext: RequestContext = {
  userId: 'admin-user-001',
  tenantId: 'tenant-001',
  email: 'admin@school.edu',
  role: 'TenantAdmin',
  jwtToken: 'mock-jwt-token',
};

const mockCreateDto: CreateCourseDto = {
  courseCode: 'MATH101',
  courseName: 'Algebra 1',
  schoolId: 'school-001',
  gradeLevels: ['9', '10'],
  credits: 1,
  subjectArea: 'mathematics',
  courseType: 'required',
  typicalDuration: 'year',
  description: 'Introduction to algebraic concepts',
};

function makeMockCourseEntity(overrides: Partial<Course> = {}): Course {
  return {
    tenantId: 'tenant-001',
    entityKey: 'COURSE#school-001#course-001',
    entityType: 'COURSE',
    courseId: 'course-001',
    courseCode: 'MATH101',
    courseName: 'Algebra 1',
    schoolId: 'school-001',
    gradeLevels: ['9', '10'],
    credits: 1,
    subjectArea: 'mathematics',
    courseType: 'required',
    typicalDuration: 'year',
    isActive: true,
    description: 'Introduction to algebraic concepts',
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    createdBy: 'admin-user-001',
    updatedBy: 'admin-user-001',
    version: 1,
    gsi1pk: 'TENANT#tenant-001#SCHOOL#school-001',
    gsi1sk: 'COURSE#general#ALGEBRA 1',
    ...overrides,
  };
}

// ============================================
// Tests
// ============================================

describe('CoursesService', () => {
  let service: CoursesService;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCourseRules: 'enforce' } });
    mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
    mockIdentityClient.getSchool.mockResolvedValue(mockSchool);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CoursesService,
        StandardAlignmentService,
        CourseRulesService,
        { provide: DynamoDBClientService, useValue: mockDynamoDBClient },
        { provide: AcademicsEventsService, useValue: mockEventsService },
        { provide: IdentityClientService, useValue: mockIdentityClient },
        { provide: AcademicAuditService, useValue: mockAudit },
      ],
    }).compile();

    service = module.get<CoursesService>(CoursesService);
    // Mock the lazy TenantMetadataReader so no real DDB call is made; default
    // to no archetype (curriculum default unset) — GB2.4 tests override this.
    (service as any)._tenantMetadataReader = {
      getArchetype: jest.fn().mockResolvedValue(undefined),
    };
    (module.get(CourseRulesService) as any)._tenantMetadataReader = {
      getArchetype: jest.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
  });

  // ------------------------------------------
  // createCourse
  // ------------------------------------------
  describe('createCourse', () => {
    it('should create a course successfully', async () => {
      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createCourse(mockCreateDto, mockContext);

      expect(result).toBeDefined();
      expect(result.courseCode).toBe('MATH101');
      expect(result.courseName).toBe('Algebra 1');
      expect(result.schoolId).toBe('school-001');
      expect(result.isActive).toBe(true);

      expect(mockIdentityClient.getSchool).toHaveBeenCalledWith(
        'school-001',
        expect.objectContaining({ tenantId: 'tenant-001' }),
      );
      expect(mockDynamoDBClient.putItem).toHaveBeenCalledTimes(1);
      expect(mockEventsService.publishCourseCreated).toHaveBeenCalled();
    });

    // GB2.4 — curriculum default from the governance profile.
    describe('curriculumRef defaulting from archetype (GB2.4)', () => {
      const setArchetype = (archetype: string | undefined) => {
        (service as any)._tenantMetadataReader = {
          getArchetype: jest.fn().mockResolvedValue(archetype),
        };
      };
      const persistedCurriculumRef = () =>
        (mockDynamoDBClient.putItem.mock.calls[0][1] as Course).curriculumRef;

      beforeEach(() => {
        mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
        mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
        mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      });

      it('PABSON + omitted curriculumRef → CDC_NCF_2076', async () => {
        setArchetype('PABSON');
        await service.createCourse(mockCreateDto, mockContext);
        expect(persistedCurriculumRef()).toBe('CDC_NCF_2076');
      });

      it('GENERIC + omitted curriculumRef → CCSS', async () => {
        setArchetype('GENERIC');
        await service.createCourse(mockCreateDto, mockContext);
        expect(persistedCurriculumRef()).toBe('CCSS');
      });

      it('an explicit curriculumRef wins over the archetype default', async () => {
        setArchetype('PABSON');
        await service.createCourse(
          { ...mockCreateDto, curriculumRef: 'CCSS' } as CreateCourseDto,
          mockContext,
        );
        expect(persistedCurriculumRef()).toBe('CCSS');
      });

      it('unresolvable archetype leaves curriculumRef unset', async () => {
        setArchetype(undefined);
        await service.createCourse(mockCreateDto, mockContext);
        expect(persistedCurriculumRef()).toBeUndefined();
      });

      it('infra failure (getArchetype throws) → curriculumRef unset, logged loud', async () => {
        (service as any)._tenantMetadataReader = {
          getArchetype: jest.fn().mockRejectedValue(new Error('DDB GetItem denied')),
        };
        const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
        await service.createCourse(mockCreateDto, mockContext);
        expect(persistedCurriculumRef()).toBeUndefined(); // degrade, not crash
        expect(errorSpy).toHaveBeenCalled(); // infra error is loud (ERROR), not a silent WARN
      });
    });

    it('should throw NotFoundException if school does not exist', async () => {
      mockIdentityClient.getSchool.mockRejectedValue({ response: { status: 404 } });

      await expect(service.createCourse(mockCreateDto, mockContext))
        .rejects.toThrow(NotFoundException);

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('should throw ConflictException if course code already exists in school', async () => {
      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockCourseEntity()],
        hasMore: false,
      });

      await expect(service.createCourse(mockCreateDto, mockContext))
        .rejects.toThrow(ConflictException);
      await expect(service.createCourse(mockCreateDto, mockContext)).rejects.toMatchObject({
        response: { code: 'COURSE_CODE_TAKEN', meta: { existingCourseId: 'course-001', suggestion: 'MATH101-2' } },
      });

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('refuses a duplicate code even with acadCourseRules off, as before', async () => {
      process.env.CORE_FLAGS_JSON = '{}';
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [makeMockCourseEntity()], hasMore: false });
      await expect(service.createCourse(mockCreateDto, mockContext)).rejects.toThrow(ConflictException);
    });

    it('refuses grades the school does not offer, with COURSE_GRADE_NOT_OFFERED', async () => {
      await expect(
        service.createCourse({ ...mockCreateDto, gradeLevels: ['10', '11'] }, mockContext),
      ).rejects.toMatchObject({ response: { code: 'COURSE_GRADE_NOT_OFFERED', meta: { grades: ['11'] } } });
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('creates a course outside the school grades while acadCourseRules is off', async () => {
      process.env.CORE_FLAGS_JSON = '{}';
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      await expect(service.createCourse({ ...mockCreateDto, gradeLevels: ['11'] }, mockContext)).resolves.toBeDefined();
    });

    it('refuses a credit type the course type does not allow', async () => {
      await expect(
        service.createCourse({ ...mockCreateDto, courseType: 'ap', creditType: 'honors' }, mockContext),
      ).rejects.toMatchObject({ response: { code: 'COURSE_CREDIT_TYPE_MISMATCH', meta: { allowed: ['ap'] } } });
    });

    it('returns a possible-duplicate warning and still creates the course (ACAD-2.B03)', async () => {
      process.env.CORE_FLAGS_JSON = '{}';
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockCourseEntity({ courseId: 'other-1', courseCode: 'ALG-OLD', courseName: '  ALGEBRA   1', gradeLevels: ['10'] })],
        hasMore: false,
      });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createCourse(mockCreateDto, mockContext);

      expect(mockDynamoDBClient.putItem).toHaveBeenCalledTimes(1);
      expect(result.warnings).toEqual([expect.objectContaining({
        code: 'COURSE_POSSIBLE_DUPLICATE',
        severity: 'warning',
        meta: { matches: [expect.objectContaining({ courseId: 'other-1', courseCode: 'ALG-OLD' })] },
      })]);
    });

    it('leaves warnings out when there are none', async () => {
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      const result = await service.createCourse(mockCreateDto, mockContext);
      expect(result).not.toHaveProperty('warnings');
    });

    it('stores the requirement sent, or derives it from the subject and grades (ACAD-2.B05)', async () => {
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      const sent = await service.createCourse({ ...mockCreateDto, requirement: 'school_added' }, mockContext);
      expect(mockDynamoDBClient.putItem.mock.calls[0][1]).toMatchObject({ requirement: 'school_added' });
      expect(sent.requirement).toBe('school_added');

      await service.createCourse({ ...mockCreateDto, courseCode: 'OCS-6', academicSubject: 'optional_computer_science', gradeLevels: ['6', '7'] }, mockContext);
      expect(mockDynamoDBClient.putItem.mock.calls[1][1]).toMatchObject({ requirement: 'school_added' });
    });

    it('derives the requirement on read for a course saved without one', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ courseType: 'elective' }));
      expect((await service.getCourse('course-001', 'school-001', mockContext)).requirement).toBe('optional');
    });

    it('defaults the credit type from the course type when none is sent', async () => {
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      await service.createCourse({ ...mockCreateDto, courseType: 'elective' }, mockContext);
      expect(mockDynamoDBClient.putItem.mock.calls[0][1]).toMatchObject({ creditType: 'elective' });
    });

    it.each(['off', undefined])('stores no credit type it was not sent while acadCourseRules is %s', async (mode) => {
      process.env.CORE_FLAGS_JSON = JSON.stringify(mode ? { academics: { acadCourseRules: mode } } : {});
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      await service.createCourse({ ...mockCreateDto, courseType: 'elective' }, mockContext);
      expect(mockDynamoDBClient.putItem.mock.calls[0][1].creditType).toBeUndefined();
    });

    it('should validate prerequisites if provided', async () => {
      const dtoWithPrereqs: CreateCourseDto = {
        ...mockCreateDto,
        courseCode: 'MATH201',
        courseName: 'Algebra 2',
        prerequisites: ['prereq-course-001'],
      };

      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.batchGetItems.mockResolvedValue([
        makeMockCourseEntity({ courseId: 'prereq-course-001' }),
      ]);
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createCourse(dtoWithPrereqs, mockContext);

      expect(result.prerequisites).toEqual(['prereq-course-001']);
      expect(mockDynamoDBClient.batchGetItems).toHaveBeenCalled();
    });

    it('should throw BadRequestException if a prerequisite does not exist', async () => {
      const dtoWithBadPrereqs: CreateCourseDto = {
        ...mockCreateDto,
        prerequisites: ['nonexistent-course'],
      };

      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.batchGetItems.mockResolvedValue([]);

      await expect(service.createCourse(dtoWithBadPrereqs, mockContext))
        .rejects.toThrow(BadRequestException);
    });

    it('should not block on event publishing failure', async () => {
      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      mockEventsService.publishCourseCreated.mockRejectedValue(new Error('EventBridge down'));

      const result = await service.createCourse(mockCreateDto, mockContext);

      expect(result).toBeDefined();
      expect(result.courseCode).toBe('MATH101');
    });
  });

  // ------------------------------------------
  // getCourse
  // ------------------------------------------
  describe('getCourse', () => {
    it('should return a course by ID', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());

      const result = await service.getCourse('course-001', 'school-001', mockContext);

      expect(result.courseId).toBe('course-001');
      expect(result.courseName).toBe('Algebra 1');
    });

    it('should throw NotFoundException if course does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(service.getCourse('nonexistent', 'school-001', mockContext))
        .rejects.toThrow(NotFoundException);
    });
  });

  // ------------------------------------------
  // listCourses
  // ------------------------------------------
  describe('listCourses', () => {
    it('should return paginated list of courses', async () => {
      const courses = [
        makeMockCourseEntity({ courseId: 'c1', courseCode: 'MATH101' }),
        makeMockCourseEntity({ courseId: 'c2', courseCode: 'ENG101', courseName: 'English 1', subjectArea: 'english_language_arts' }),
      ];
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({
        items: courses,
        hasMore: false,
        lastEvaluatedKey: undefined,
      });

      const result = await service.listCourses('school-001', mockContext);

      expect(result.items).toHaveLength(2);
      expect(result.hasMore).toBe(false);
    });

    it('returns the authoritative total from countGSI on the first page (not items.length)', async () => {
      // A filtered Query applies its filter after the Limit, so the first page's
      // item count can understate the real match count; `total` must come from
      // the COUNT pass, which the page-derived `items.length` cannot see.
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({
        items: [makeMockCourseEntity({ courseId: 'c1', courseCode: 'MATH101' })],
        hasMore: true,
        lastEvaluatedKey: 'cursor-2',
      });
      mockDynamoDBClient.countGSI.mockResolvedValue(50);

      const result = await service.listCourses('school-001', mockContext);

      expect(result.total).toBe(50);
      expect(result.items).toHaveLength(1);
      expect(mockDynamoDBClient.countGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        expect.any(String),
        'COURSE#',
        'begins_with',
        'entityType = :entityType AND (attribute_not_exists(isActive) OR isActive = :isActive) AND (attribute_not_exists(archived) OR archived = :archived)',
        { ':entityType': 'COURSE', ':isActive': true, ':archived': false },
        undefined,
      );
    });

    it('leaves archived courses out by default, and lists only them or both on request (ACAD-2.B07)', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({ items: [], hasMore: false });
      const filterOf = (n: number) => [mockDynamoDBClient.queryGSIFilled.mock.calls[n][5], mockDynamoDBClient.queryGSIFilled.mock.calls[n][6]];

      await service.listCourses('school-001', mockContext, 50, undefined, { isActive: true });
      await service.listCourses('school-001', mockContext, 50, undefined, { archived: 'true' });
      await service.listCourses('school-001', mockContext, 50, undefined, { archived: 'any' });

      expect(filterOf(0)).toEqual(['entityType = :entityType AND (attribute_not_exists(isActive) OR isActive = :isActive) AND (attribute_not_exists(archived) OR archived = :archived)', { ':entityType': 'COURSE', ':isActive': true, ':archived': false }]);
      expect(filterOf(1)).toEqual(['entityType = :entityType AND (attribute_not_exists(isActive) OR isActive = :isActive) AND archived = :archived', { ':entityType': 'COURSE', ':isActive': true, ':archived': true }]);
      expect(filterOf(2)).toEqual(['entityType = :entityType AND (attribute_not_exists(isActive) OR isActive = :isActive)', { ':entityType': 'COURSE', ':isActive': true }]);
    });

    it('leaves deleted courses out unless isActive=false is asked for (#1751)', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.countGSI.mockResolvedValue(0);
      const filterOf = (n: number) => [mockDynamoDBClient.queryGSIFilled.mock.calls[n][5], mockDynamoDBClient.queryGSIFilled.mock.calls[n][6]];

      await service.listCourses('school-001', mockContext);
      await service.listCourses('school-001', mockContext, 50, undefined, { isActive: false });

      expect(filterOf(0)[0]).toContain('(attribute_not_exists(isActive) OR isActive = :isActive)');
      expect(filterOf(1)).toEqual(['entityType = :entityType AND isActive = :isActive AND (attribute_not_exists(archived) OR archived = :archived)', { ':entityType': 'COURSE', ':isActive': false, ':archived': false }]);
      const count = mockDynamoDBClient.countGSI.mock.calls[0];
      expect(count[5]).toBe(filterOf(0)[0]);
    });

    it('does NOT recompute total on a subsequent page (cursor present)', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({ items: [], hasMore: false, lastEvaluatedKey: undefined });
      mockDynamoDBClient.countGSI.mockClear();

      const cursor = Buffer.from(
        JSON.stringify({ tenantId: 'tenant-001', entityKey: 'COURSE#school-001#c1', gsi1pk: 'TENANT#tenant-001#SCHOOL#school-001', gsi1sk: 'COURSE#MATH101' }),
      ).toString('base64');
      const result = await service.listCourses('school-001', mockContext, 50, cursor);

      expect(mockDynamoDBClient.countGSI).not.toHaveBeenCalled();
      expect(result.total).toBeUndefined();
    });

    it('should pass filter expressions for subjectArea', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({
        items: [],
        hasMore: false,
        lastEvaluatedKey: undefined,
      });

      await service.listCourses('school-001', mockContext, 50, undefined, {
        subjectArea: 'mathematics',
      });

      expect(mockDynamoDBClient.queryGSIFilled).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        expect.any(String),
        'COURSE#',
        'begins_with',
        expect.stringContaining('subjectArea = :subjectArea'),
        expect.objectContaining({ ':subjectArea': 'mathematics' }),
        undefined,
        50,
        true,
        undefined,
      );
    });

    it('should pass search term filter', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({
        items: [],
        hasMore: false,
        lastEvaluatedKey: undefined,
      });

      await service.listCourses('school-001', mockContext, 50, undefined, {
        searchTerm: 'algebra',
      });

      expect(mockDynamoDBClient.queryGSIFilled).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        expect.any(String),
        'COURSE#',
        'begins_with',
        expect.stringContaining('contains(courseName, :search)'),
        expect.objectContaining({ ':search': 'algebra' }),
        undefined,
        50,
        true,
        undefined,
      );
    });
  });

  // ------------------------------------------
  // updateCourse
  // ------------------------------------------
  describe('updateCourse', () => {
    it('should update a course successfully', async () => {
      const existing = makeMockCourseEntity();
      const updated = makeMockCourseEntity({
        courseName: 'Algebra 1 Honors',
        updatedAt: '2025-06-01T00:00:00.000Z',
        version: 2,
      });

      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.updateItem.mockResolvedValue(updated);

      const dto: UpdateCourseDto = { courseName: 'Algebra 1 Honors' };
      const result = await service.updateCourse('course-001', 'school-001', dto, mockContext);

      expect(result.courseName).toBe('Algebra 1 Honors');
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-001',
        'COURSE#school-001#course-001',
        expect.stringContaining('SET'),
        expect.objectContaining({ ':courseName': 'Algebra 1 Honors' }),
        'version = :currentVersion',
        undefined,
      );
      expect(mockEventsService.publishCourseUpdated).toHaveBeenCalled();
    });

    it('Phase 2: PATCHing academicSubject re-derives the authoritative subjectArea (lockstep)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
      mockDynamoDBClient.updateItem.mockResolvedValue(
        makeMockCourseEntity({ academicSubject: 'nepali', subjectArea: 'world_languages', version: 2 }),
      );

      // Operator sends a contradictory coarse value alongside the granular one;
      // the derived rollup must win.
      const dto: UpdateCourseDto = { academicSubject: 'nepali', subjectArea: 'mathematics' };
      await service.updateCourse('course-001', 'school-001', dto, mockContext);

      const setExpr = mockDynamoDBClient.updateItem.mock.calls[0][3] as string;
      const values = mockDynamoDBClient.updateItem.mock.calls[0][4];
      expect(setExpr).toContain('subjectArea = :subjectArea');
      expect(values[':subjectArea']).toBe('world_languages');
    });

    it('should throw NotFoundException if course does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      const dto: UpdateCourseDto = { courseName: 'New Name' };
      await expect(service.updateCourse('nonexistent', 'school-001', dto, mockContext))
        .rejects.toThrow(NotFoundException);
    });

    it('should reject self-referencing prerequisites', async () => {
      const existing = makeMockCourseEntity();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);

      const dto: UpdateCourseDto = { prerequisites: ['course-001'] };
      await expect(service.updateCourse('course-001', 'school-001', dto, mockContext))
        .rejects.toThrow(BadRequestException);
      process.env.CORE_FLAGS_JSON = '{}';
      await expect(service.updateCourse('course-001', 'school-001', dto, mockContext)).rejects.toMatchObject({
        response: { code: 'COURSE_PREREQ_CYCLE', meta: { cycle: ['MATH101', 'MATH101'] } },
      });
    });

    it('warns when a grade change makes the course look like another one (ACAD-2.B03)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ gradeLevels: ['9'] }));
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockCourseEntity(), makeMockCourseEntity({ courseId: 'other-1', courseCode: 'ALG-B', gradeLevels: ['10'] })],
        hasMore: false,
      });
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ gradeLevels: ['9', '10'], version: 2 }));

      const result = await service.updateCourse('course-001', 'school-001', { gradeLevels: ['9', '10'] }, mockContext);

      expect(result.warnings).toEqual([expect.objectContaining({
        code: 'COURSE_POSSIBLE_DUPLICATE',
        meta: { matches: [expect.objectContaining({ courseId: 'other-1' })] },
      })]);
    });

    it('does not judge duplicates on a PATCH that changes neither name nor grades', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockCourseEntity({ courseId: 'other-1', courseCode: 'ALG-B' })],
        hasMore: false,
      });
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ version: 2 }));

      const result = await service.updateCourse('course-001', 'school-001', { description: 'New' }, mockContext);

      expect(result).not.toHaveProperty('warnings');
    });

    describe('archive (ACAD-2.B07, acadCourseArchive)', () => {
      const archiveOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCourseRules: 'enforce', acadCourseArchive: 'on' } }); };

      it('refuses an archive change while the flag is off, before writing', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
        await expect(service.updateCourse('course-001', 'school-001', { archived: true }, mockContext))
          .rejects.toMatchObject({ response: { code: 'COURSE_ARCHIVE_NOT_ENABLED' } });
        expect(mockAudit.commit).not.toHaveBeenCalled();
        expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
      });

      it('lets a PATCH that keeps the archived state through while the flag is off', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
        mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ version: 2 }));
        await expect(service.updateCourse('course-001', 'school-001', { archived: false, courseName: 'X' }, mockContext)).resolves.toBeDefined();
        expect(mockAudit.commit).not.toHaveBeenCalled();
      });

      it('archives with its audit row in one transaction and keeps isActive', async () => {
        archiveOn();
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(makeMockCourseEntity())
          .mockResolvedValueOnce(makeMockCourseEntity({ archived: true, archivedAt: '2026-11-20T00:00:00.000Z', version: 2 }));

        const result = await service.updateCourse('course-001', 'school-001', { archived: true }, mockContext);

        const [, , items, events] = mockAudit.commit.mock.calls[0];
        expect(items[0].Update.UpdateExpression).toContain('archived = :archived');
        expect(items[0].Update.UpdateExpression).not.toContain('isActive');
        expect(items[0].Update.ExpressionAttributeValues).toMatchObject({ ':archived': true, ':archivedBy': 'admin-user-001' });
        expect(events).toEqual([expect.objectContaining({ action: 'COURSE_ARCHIVED', before: { archived: false }, after: { archived: true }, target: { type: 'COURSE', id: 'course-001' } })]);
        expect(result).toMatchObject({ archived: true, isActive: true, archivedAt: '2026-11-20T00:00:00.000Z' });
      });

      it('archives under enforce as well as on', async () => {
        process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCourseRules: 'enforce', acadCourseArchive: 'enforce' } });
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(makeMockCourseEntity())
          .mockResolvedValueOnce(makeMockCourseEntity({ archived: true, version: 2 }));
        await expect(service.updateCourse('course-001', 'school-001', { archived: true }, mockContext)).resolves.toMatchObject({ archived: true });
        expect(mockAudit.commit).toHaveBeenCalledTimes(1);
      });

      it('refuses archiving while active sections exist', async () => {
        archiveOn();
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
        mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [{ sectionId: 's-1', isActive: true }], hasMore: false });
        await expect(service.updateCourse('course-001', 'school-001', { archived: true }, mockContext))
          .rejects.toMatchObject({ response: { code: 'COURSE_HAS_ACTIVE_SECTIONS', meta: { sectionCount: 1 } } });
        expect(mockAudit.commit).not.toHaveBeenCalled();
      });

      it('unarchives and reactivates in one transaction with one audit row each', async () => {
        archiveOn();
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(makeMockCourseEntity({ archived: true, isActive: false }))
          .mockResolvedValueOnce(makeMockCourseEntity({ archived: false, version: 2 }));

        await service.updateCourse('course-001', 'school-001', { archived: false, isActive: true }, mockContext);

        expect(mockAudit.commit).toHaveBeenCalledTimes(1);
        expect(mockAudit.commit.mock.calls[0][3].map((e: { action: string }) => e.action)).toEqual(['COURSE_ACTIVATED', 'COURSE_UNARCHIVED']);
        expect(mockAudit.commit.mock.calls[0][2][0].Update.ExpressionAttributeValues).toMatchObject({ ':archived': false, ':archivedAt': null });
      });
    });

    it('PATCH sets the requirement (ACAD-2.B05)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ requirement: 'optional', version: 2 }));
      const result = await service.updateCourse('course-001', 'school-001', { requirement: 'optional' }, mockContext);
      expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).toMatchObject({ ':requirement': 'optional' });
      expect(result.requirement).toBe('optional');
    });

    it('resets a credit type the new course type no longer allows', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ creditType: 'academic' }));
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ courseType: 'ap', creditType: 'ap' }));

      await service.updateCourse('course-001', 'school-001', { courseType: 'ap' }, mockContext);

      expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).toMatchObject({ ':courseType': 'ap', ':creditType': 'ap' });
    });

    it.each(['off', undefined])('leaves a stored credit type alone while acadCourseRules is %s', async (mode) => {
      process.env.CORE_FLAGS_JSON = JSON.stringify(mode ? { academics: { acadCourseRules: mode } } : {});
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ creditType: 'academic' }));
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ courseType: 'ap' }));

      await service.updateCourse('course-001', 'school-001', { courseType: 'ap' }, mockContext);

      expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).toMatchObject({ ':courseType': 'ap' });
      expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).not.toHaveProperty(':creditType');
    });

    it('keeps a credit type the new course type still allows', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ creditType: 'academic' }));
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ courseType: 'honors' }));

      await service.updateCourse('course-001', 'school-001', { courseType: 'honors' }, mockContext);

      expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).not.toHaveProperty(':creditType');
    });

    it('refuses removing a grade while an active section has students in it', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ gradeLevels: ['9', '10'] }));
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c: unknown, _i: string, _pk: string, sk: string) => {
        if (sk === 'SECTION#course-001#') return { items: [{ sectionId: 'sec-1', isActive: true }], hasMore: false };
        if (sk === 'SEC_ENROLL#sec-1#') return { items: [{ currentGradeLevel: 'Class 10' }], hasMore: false };
        return { items: [], hasMore: false };
      });

      await expect(
        service.updateCourse('course-001', 'school-001', { gradeLevels: ['9'] }, mockContext),
      ).rejects.toMatchObject({
        response: { code: 'COURSE_GRADE_HAS_SECTIONS', meta: { grades: [{ grade: '10', sectionCount: 1 }] } },
      });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('allows removing a grade no active section uses', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ gradeLevels: ['9', '10'] }));
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity({ gradeLevels: ['9'] }));

      await expect(
        service.updateCourse('course-001', 'school-001', { gradeLevels: ['9'] }, mockContext),
      ).resolves.toBeDefined();
    });

    it('does not re-check grades already on a legacy course', async () => {
      mockIdentityClient.getSchool.mockResolvedValue({ ...mockSchool, enabledGradeLevels: ['9'] });
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity({ gradeLevels: ['9', '10'] }));
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockCourseEntity());

      await expect(
        service.updateCourse('course-001', 'school-001', { gradeLevels: ['9', '10'], courseName: 'X' }, mockContext),
      ).resolves.toBeDefined();
      expect(mockIdentityClient.getSchool).not.toHaveBeenCalled();
    });

    it('should validate updated prerequisites exist', async () => {
      const existing = makeMockCourseEntity();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.batchGetItems.mockResolvedValue([]);

      const dto: UpdateCourseDto = { prerequisites: ['missing-course'] };
      await expect(service.updateCourse('course-001', 'school-001', dto, mockContext))
        .rejects.toThrow(BadRequestException);
    });

    it('should update GSI1SK when courseName changes', async () => {
      const existing = makeMockCourseEntity();
      const updated = makeMockCourseEntity({ courseName: 'Pre-Algebra', version: 2 });

      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.updateItem.mockResolvedValue(updated);

      const dto: UpdateCourseDto = { courseName: 'Pre-Algebra' };
      await service.updateCourse('course-001', 'school-001', dto, mockContext);

      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.any(String),
        expect.stringContaining('gsi1sk = :gsi1sk'),
        expect.objectContaining({ ':gsi1sk': 'COURSE#general#PRE-ALGEBRA' }),
        expect.any(String),
        undefined,
      );
    });
  });

  // ------------------------------------------
  // deleteCourse
  // ------------------------------------------
  describe('deleteCourse', () => {
    it('soft-deletes a course with its audit row in one transaction', async () => {
      const existing = makeMockCourseEntity();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);

      await service.deleteCourse('course-001', 'school-001', mockContext);

      expect(mockAudit.commit).toHaveBeenCalledWith(
        expect.anything(),
        mockContext,
        [expect.objectContaining({ Update: expect.objectContaining({
          Key: { tenantId: 'tenant-001', entityKey: 'COURSE#school-001#course-001' },
          UpdateExpression: expect.stringContaining('isActive = :isActive'),
          ExpressionAttributeValues: expect.objectContaining({ ':isActive': false }),
        }) })],
        [expect.objectContaining({ action: 'COURSE_DEACTIVATED', before: { isActive: true }, after: { isActive: false } })],
      );
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
      expect(mockEventsService.publishCourseDeleted).toHaveBeenCalledWith(
        'tenant-001',
        'course-001',
        'school-001',
      );
    });

    it('refuses with the active section count, reading past filtered-out pages', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
      const more = Buffer.from(JSON.stringify({ k: 1 })).toString('base64');
      mockDynamoDBClient.queryGSI
        .mockResolvedValueOnce({ items: [], hasMore: true, lastEvaluatedKey: more })
        .mockResolvedValueOnce({ items: [{ sectionId: 'a', isActive: true }, { sectionId: 'b', isActive: 'true' }], hasMore: false });

      await expect(service.deleteCourse('course-001', 'school-001', mockContext)).rejects.toMatchObject({
        response: { code: 'COURSE_HAS_ACTIVE_SECTIONS', meta: { sectionCount: 2 } },
      });
      expect(mockAudit.commit).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException if course does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(service.deleteCourse('nonexistent', 'school-001', mockContext))
        .rejects.toThrow(NotFoundException);

      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('should not block on event publishing failure', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourseEntity());
      mockEventsService.publishCourseDeleted.mockRejectedValue(new Error('EventBridge down'));

      await expect(service.deleteCourse('course-001', 'school-001', mockContext))
        .resolves.toBeUndefined();
    });
  });

  // ------------------------------------------
  // Sprint A.2 — Course extension fields (A.2.1 + A.2.2)
  // ------------------------------------------
  describe('A.2 Course extension fields', () => {
    it('createCourse persists academicSubject, stateSubjectCode, curriculumRef when provided', async () => {
      const dtoWithExtension: CreateCourseDto = {
        ...mockCreateDto,
        courseCode: 'NCF-MATH-G68',
        courseName: 'C. Mathematics',
        academicSubject: 'mathematics',
        stateSubjectCode: '006',
        curriculumRef: 'CDC_NCF_2076',
      };

      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createCourse(dtoWithExtension, mockContext);

      expect(result.academicSubject).toBe('mathematics');
      expect(result.stateSubjectCode).toBe('006');
      expect(result.curriculumRef).toBe('CDC_NCF_2076');

      // Verify the entity persisted to DDB carried all 3 fields
      const persistedEntity = mockDynamoDBClient.putItem.mock.calls[0][1];
      expect(persistedEntity.academicSubject).toBe('mathematics');
      expect(persistedEntity.stateSubjectCode).toBe('006');
      expect(persistedEntity.curriculumRef).toBe('CDC_NCF_2076');
    });

    it('Phase 2: derives the coarse subjectArea from academicSubject (authoritative, overrides an inconsistent client value)', async () => {
      // academicSubject 'nepali' rolls up to 'world_languages'. The DTO sends a
      // contradictory coarse subjectArea ('mathematics'); the derived rollup must
      // win so the two never drift.
      const dto: CreateCourseDto = {
        ...mockCreateDto,
        courseCode: 'NCF-NEP-G68',
        courseName: 'Nepali',
        academicSubject: 'nepali',
        subjectArea: 'mathematics',
      };

      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createCourse(dto, mockContext);

      expect(result.academicSubject).toBe('nepali');
      expect(result.subjectArea).toBe('world_languages');
      expect(mockDynamoDBClient.putItem.mock.calls[0][1].subjectArea).toBe('world_languages');
    });

    it('Phase 2: fails loud (400) when academicSubject has no subjectArea mapping (bypassed-pipe guard)', async () => {
      // The HTTP path can't reach this (Zod enforces the enum), but internal
      // callers build the DTO in code — the service must not persist
      // subjectArea: undefined.
      const dto = {
        ...mockCreateDto,
        courseCode: 'BOGUS-1',
        academicSubject: 'not_a_real_subject',
      } as unknown as CreateCourseDto;

      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });

      await expect(service.createCourse(dto, mockContext)).rejects.toThrow(/Unable to derive subjectArea/);
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('single-field path: derives the Core subjectArea when only academicSubject is supplied', async () => {
      // The single-field UI sends only the granular Edge (academicSubject); the
      // Core Ed-Fi rollup (subjectArea) is now optional and derived server-side.
      const dto = {
        ...mockCreateDto,
        courseCode: 'NCF-NEP-G45',
        academicSubject: 'nepali',
        subjectArea: undefined,
      } as unknown as CreateCourseDto;

      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createCourse(dto, mockContext);
      expect(result.subjectArea).toBe('world_languages');
    });

    it('EITHER-OR: rejects (400) when neither subjectArea nor academicSubject is provided', async () => {
      const dto = {
        ...mockCreateDto,
        courseCode: 'NOSUBJ-1',
        subjectArea: undefined,
        academicSubject: undefined,
      } as unknown as CreateCourseDto;

      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });

      await expect(service.createCourse(dto, mockContext)).rejects.toThrow(
        /either subjectArea.*or academicSubject/i,
      );
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('createCourse remains back-compat when new fields are omitted (legacy DTO shape)', async () => {
      // mockCreateDto deliberately has no A.2 fields — proves V1 back-compat.
      mockIdentityClient.getSchool.mockResolvedValue(mockSchool);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createCourse(mockCreateDto, mockContext);

      expect(result).toBeDefined();
      expect(result.academicSubject).toBeUndefined();
      expect(result.stateSubjectCode).toBeUndefined();
      expect(result.curriculumRef).toBeUndefined();
      // subjectArea (existing Ed-Fi rollup) still present.
      expect(result.subjectArea).toBe('mathematics');
    });

    it('updateCourse PATCH-ing extension fields populates them on legacy rows', async () => {
      const legacyEntity = makeMockCourseEntity();
      expect(legacyEntity.academicSubject).toBeUndefined();
      expect(legacyEntity.curriculumRef).toBeUndefined();

      mockDynamoDBClient.getItem.mockResolvedValue(legacyEntity);
      mockDynamoDBClient.updateItem.mockResolvedValue(
        makeMockCourseEntity({
          academicSubject: 'mathematics',
          curriculumRef: 'CDC_NCF_2076',
          stateSubjectCode: '006',
          version: 2,
        }),
      );

      const patchDto: UpdateCourseDto = {
        academicSubject: 'mathematics',
        curriculumRef: 'CDC_NCF_2076',
        stateSubjectCode: '006',
      };

      const result = await service.updateCourse(
        'course-001',
        'school-001',
        patchDto,
        mockContext,
      );

      // updateItem received the new fields in the SET expression
      const updateCall = mockDynamoDBClient.updateItem.mock.calls[0];
      const setExpr = updateCall[3] as string;
      const exprValues = updateCall[4] as Record<string, unknown>;

      expect(setExpr).toContain('academicSubject = :academicSubject');
      expect(setExpr).toContain('curriculumRef = :curriculumRef');
      expect(setExpr).toContain('stateSubjectCode = :stateSubjectCode');
      expect(exprValues[':academicSubject']).toBe('mathematics');
      expect(exprValues[':curriculumRef']).toBe('CDC_NCF_2076');
      expect(exprValues[':stateSubjectCode']).toBe('006');

      expect(result.academicSubject).toBe('mathematics');
      expect(result.curriculumRef).toBe('CDC_NCF_2076');
      expect(result.stateSubjectCode).toBe('006');
    });

    it('updateCourse without extension fields preserves legacy rows unchanged on those fields', async () => {
      const existing = makeMockCourseEntity();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.updateItem.mockResolvedValue(
        makeMockCourseEntity({ courseName: 'Algebra 1 Honors', version: 2 }),
      );

      const patchDto: UpdateCourseDto = { courseName: 'Algebra 1 Honors' };

      await service.updateCourse('course-001', 'school-001', patchDto, mockContext);

      // SET expression should NOT mention the new fields when DTO omits them
      const updateCall = mockDynamoDBClient.updateItem.mock.calls[0];
      const setExpr = updateCall[3] as string;
      const exprValues = updateCall[4] as Record<string, unknown>;

      expect(setExpr).not.toContain('academicSubject');
      expect(setExpr).not.toContain('curriculumRef');
      expect(setExpr).not.toContain('stateSubjectCode');
      expect(exprValues[':academicSubject']).toBeUndefined();
      expect(exprValues[':curriculumRef']).toBeUndefined();
      expect(exprValues[':stateSubjectCode']).toBeUndefined();
    });
  });

  // ------------------------------------------
  // #1528 — Course rename propagation to sections
  // ------------------------------------------
  describe('course rename propagation (#1528)', () => {
    it('awaits section propagation before updateCourse resolves', async () => {
      const existing = makeMockCourseEntity();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c, _idx, _pk, sk: string) => {
        if (sk === 'SECTION#course-001#') {
          return { items: [{ sectionId: 'sec-1' }], hasMore: false };
        }
        return { items: [], hasMore: false };
      });

      let releaseSectionUpdate!: () => void;
      const sectionUpdateGate = new Promise<void>((resolve) => {
        releaseSectionUpdate = resolve;
      });

      mockDynamoDBClient.updateItem
        .mockResolvedValueOnce(makeMockCourseEntity({ courseName: 'Algebra 1 Honors', version: 2 }))
        .mockImplementationOnce(async () => {
          await sectionUpdateGate;
          return {};
        });

      let updateResolved = false;
      const promise = service
        .updateCourse('course-001', 'school-001', { courseName: 'Algebra 1 Honors' }, mockContext)
        .then((res) => {
          updateResolved = true;
          return res;
        });

      // Flush microtasks — updateCourse must still be waiting for section propagation
      await new Promise((r) => setImmediate(r));
      expect(updateResolved).toBe(false);

      releaseSectionUpdate();
      const result = await promise;
      expect(updateResolved).toBe(true);
      expect(result.courseName).toBe('Algebra 1 Honors');
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(2);
    });

    it('paginates across every GSI1 page and bumps version on each section', async () => {
      const existing = makeMockCourseEntity();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.updateItem
        .mockResolvedValueOnce(makeMockCourseEntity({ courseName: 'Algebra II', version: 2 }))
        .mockResolvedValue({});

      const cursor = Buffer.from(JSON.stringify({ entityKey: 'SECTION#school-001#sec-1' })).toString('base64');
      let sectionPage = 0;
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c, _idx, _pk, sk: string) => {
        if (sk !== 'SECTION#course-001#') {
          return { items: [], hasMore: false };
        }
        sectionPage++;
        if (sectionPage === 1) {
          return { items: [{ sectionId: 'sec-1' }], hasMore: true, lastEvaluatedKey: cursor };
        }
        return { items: [{ sectionId: 'sec-2' }, { sectionId: 'sec-3' }], hasMore: false };
      });

      await service.updateCourse('course-001', 'school-001', { courseName: 'Algebra II' }, mockContext);

      const sectionQueries = mockDynamoDBClient.queryGSI.mock.calls.filter((c) => c[3] === 'SECTION#course-001#');
      expect(sectionQueries).toHaveLength(2);
      expect(sectionQueries[1][10]).toEqual({ entityKey: 'SECTION#school-001#sec-1' });

      // 1 course update + 3 section updates across both pages
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(4);
      const sectionCalls = mockDynamoDBClient.updateItem.mock.calls.slice(1);
      expect(sectionCalls.map((c) => c[2])).toEqual([
        'SECTION#school-001#sec-1',
        'SECTION#school-001#sec-2',
        'SECTION#school-001#sec-3',
      ]);
      for (const call of sectionCalls) {
        expect(call[3]).toContain('#version = if_not_exists(#version, :zero) + :inc');
        expect(call[4]).toMatchObject({
          ':courseName': 'Algebra II',
          ':courseCode': 'MATH101',
          ':zero': 0,
          ':inc': 1,
        });
        expect(call[6]).toEqual({ '#version': 'version' });
      }
    });

    it('isolates per-section update failures and continues updating remaining sections', async () => {
      const existing = makeMockCourseEntity();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c, _idx, _pk, sk: string) => {
        if (sk === 'SECTION#course-001#') {
          return { items: [{ sectionId: 'sec-1' }, { sectionId: 'sec-2' }], hasMore: false };
        }
        return { items: [], hasMore: false };
      });
      mockDynamoDBClient.updateItem
        .mockResolvedValueOnce(makeMockCourseEntity({ courseName: 'Geometry', version: 2 }))
        .mockRejectedValueOnce(new Error('DDB throttle'))
        .mockResolvedValueOnce({});

      const result = await service.updateCourse('course-001', 'school-001', { courseName: 'Geometry' }, mockContext);

      expect(result.courseName).toBe('Geometry');
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(3);
      expect(mockDynamoDBClient.updateItem.mock.calls[2][2]).toBe('SECTION#school-001#sec-2');
    });
  });
});
