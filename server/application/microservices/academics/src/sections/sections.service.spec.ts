/**
 * Sections Service Unit Tests
 *
 * Tests CRUD operations, validation logic, and event publishing
 * for the course section management service.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { SectionsService } from './sections.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { Course, CourseSection } from '../common/entities/course.entity';
import { CreateSectionDto, UpdateSectionDto } from '@aibrains/shared-types';
import { DataScopeService } from '../common/services/data-scope.service';
import { SectionRulesService } from './section-rules.service';

// ============================================
// Mocks
// ============================================

const mockDynamoDBClient = {
  getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
  getItem: jest.fn(),
  putItem: jest.fn(),
  updateItem: jest.fn(),
  deleteItem: jest.fn(),
  query: jest.fn(),
  queryGSI: jest.fn(),
  queryGSIFilled: jest.fn(),
  countGSI: jest.fn(),
  batchGetItems: jest.fn(),
  batchWriteItems: jest.fn().mockResolvedValue(undefined),
  getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
};

const mockEventsService = {
  publishSectionCreated: jest.fn().mockResolvedValue(undefined),
  publishSectionUpdated: jest.fn().mockResolvedValue(undefined),
  publishSectionDeleted: jest.fn().mockResolvedValue(undefined),
};

const mockIdentityClient = { getTenantTimezone: jest.fn().mockResolvedValue(null),
  getSchool: jest.fn(),
  validateSchoolExists: jest.fn(),
  getStaffIfExists: jest.fn(),
  getCurrentAcademicYear: jest.fn(),
  getAcademicYears: jest.fn(),
  getStaff: jest.fn().mockResolvedValue({ firstName: 'John', lastSurname: 'Smith' }),
  getSchoolConfiguration: jest.fn().mockResolvedValue({ schoolDays: [0, 1, 2, 3, 4, 5] }),
  listBellSchedules: jest.fn().mockResolvedValue([]),
  listClassPeriods: jest.fn().mockResolvedValue([]),
  getClassPeriod: jest.fn().mockResolvedValue({ classPeriodName: 'Period' }),
};

const mockDataScopeService = {
  getSchoolIdsForUser: jest.fn().mockResolvedValue(['school-001']),
  hasAccessToSchool: jest.fn().mockResolvedValue(true),
  resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-001' }),
  isSectionInScope: jest.fn().mockReturnValue(true),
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

function makeMockCourse(overrides: Partial<Course> = {}): Course {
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

function makeMockSection(overrides: Partial<CourseSection> = {}): CourseSection {
  return {
    tenantId: 'tenant-001',
    entityKey: 'SECTION#school-001#section-001',
    entityType: 'SECTION',
    sectionId: 'section-001',
    courseId: 'course-001',
    courseCode: 'MATH101',
    courseName: 'Algebra 1',
    subjectArea: 'mathematics',
    schoolId: 'school-001',
    academicYearId: 'year-001',
    sectionNumber: '001',
    primaryTeacherId: 'teacher-001',
    maxEnrollment: 30,
    currentEnrollment: 0,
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

const mockCreateDto: CreateSectionDto = {
  courseId: 'course-001',
  schoolId: 'school-001',
  academicYearId: 'year-001',
  sectionNumber: '001',
  primaryTeacherId: 'teacher-001',
  maxEnrollment: 30,
};

// ============================================
// Tests
// ============================================

describe('SectionsService', () => {
  let service: SectionsService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SectionsService,
        SectionRulesService,
        { provide: DynamoDBClientService, useValue: mockDynamoDBClient },
        { provide: AcademicsEventsService, useValue: mockEventsService },
        { provide: IdentityClientService, useValue: mockIdentityClient },
        { provide: DataScopeService, useValue: mockDataScopeService },
      ],
    }).compile();

    service = module.get<SectionsService>(SectionsService);
  });

  // ------------------------------------------
  // createSection
  // ------------------------------------------
  describe('createSection', () => {
    beforeEach(() => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse());
      mockIdentityClient.validateSchoolExists.mockResolvedValue(true);
      mockIdentityClient.getStaffIfExists.mockResolvedValue({ firstName: 'John', lastSurname: 'Smith', employmentStatus: 'active' });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
    });

    it('should create a section successfully', async () => {
      const result = await service.createSection(mockCreateDto, mockContext);

      expect(result).toBeDefined();
      expect(result.sectionNumber).toBe('001');
      expect(result.courseId).toBe('course-001');
      expect(result.primaryTeacherId).toBe('teacher-001');
      expect(result.currentEnrollment).toBe(0);
      expect(result.isActive).toBe(true);
      expect(result.courseCode).toBe('MATH101');
      expect(result.courseName).toBe('Algebra 1');
      expect(result.subjectArea).toBe('mathematics');

      expect(mockDynamoDBClient.putItem).toHaveBeenCalledTimes(1);
      expect(mockEventsService.publishSectionCreated).toHaveBeenCalled();
    });

    it('creates a classroom with no teacher (#1693) and the setup check flags it', async () => {
      const { primaryTeacherId: _omit, ...noTeacher } = mockCreateDto as any;
      const result = await service.createSection(noTeacher, mockContext);

      expect(result.primaryTeacherId).toBeUndefined();
      expect(mockIdentityClient.getStaff).not.toHaveBeenCalled();
      expect(mockDynamoDBClient.putItem).toHaveBeenCalledTimes(1);
    });

    it('still 404s a named teacher that does not exist', async () => {
      mockIdentityClient.getStaff.mockResolvedValueOnce(null);
      await expect(service.createSection(mockCreateDto, mockContext)).rejects.toThrow('Teacher');
    });

    it('keys the SECTION row under SECTION#<courseId>#<sectionNumber> in GSI1SK', async () => {
      await service.createSection(mockCreateDto, mockContext);

      const persisted = mockDynamoDBClient.putItem.mock.calls[0][1];
      expect(persisted.gsi1sk).toBe('SECTION#course-001#001');
    });

    it('rejects a create with no courseId (guard fires before any write)', async () => {
      const noCourse = { ...mockCreateDto, courseId: undefined };

      await expect(service.createSection(noCourse, mockContext))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException if course does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(service.createSection(mockCreateDto, mockContext))
        .rejects.toThrow(NotFoundException);

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException if course is inactive', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse({ isActive: false }));

      await expect(service.createSection(mockCreateDto, mockContext))
        .rejects.toThrow(BadRequestException);

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException if school does not exist', async () => {
      mockIdentityClient.validateSchoolExists.mockResolvedValue(false);

      await expect(service.createSection(mockCreateDto, mockContext))
        .rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException if teacher does not exist', async () => {
      // The service validates the PRIMARY teacher via getStaff (getStaffIfExists
      // is co-teacher only); a missing primary teacher resolves null -> NotFound.
      mockIdentityClient.getStaff.mockResolvedValueOnce(null);

      await expect(service.createSection(mockCreateDto, mockContext))
        .rejects.toThrow(NotFoundException);
    });

    it('should throw ConflictException if section number already exists for the course', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockSection()],
        hasMore: false,
      });

      await expect(service.createSection(mockCreateDto, mockContext))
        .rejects.toThrow(ConflictException);
    });

    it('should not block on event publishing failure', async () => {
      mockEventsService.publishSectionCreated.mockRejectedValue(new Error('EventBridge down'));

      const result = await service.createSection(mockCreateDto, mockContext);

      expect(result).toBeDefined();
      expect(result.sectionNumber).toBe('001');
    });
  });

  describe('bulkCreateByGrade (#1693)', () => {
    const dto = { schoolId: mockCreateDto.schoolId, academicYearId: mockCreateDto.academicYearId, gradeLevel: '7', count: 3, maxEnrollment: 40 } as any;

    beforeEach(() => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse({ gradeLevels: ['7'] } as any));
      mockIdentityClient.validateSchoolExists.mockResolvedValue(true);
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
    });

    it('creates A, B, C from the one course carrying the grade and skips letters that exist', async () => {
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c: any, _i: any, _pk: any, sk: string) =>
        sk === 'COURSE#'
          ? { items: [makeMockCourse({ gradeLevels: ['7'] } as any)], hasMore: false }
          : { items: [], hasMore: false });
      jest.spyOn(service, 'listSections').mockResolvedValue({ items: [{ sectionId: 'sec-b', sectionNumber: 'b' }], hasMore: false } as any);

      const out = await service.bulkCreateByGrade(dto, mockContext);

      expect(out.created.map((c) => c.sectionNumber)).toEqual(['A', 'C']);
      expect(out.existing).toEqual([{ sectionId: 'sec-b', sectionNumber: 'B' }]);
      expect(mockDynamoDBClient.putItem).toHaveBeenCalledTimes(2);
    });

    it('409s when two courses carry the grade and no courseId is sent', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockCourse({ courseId: 'c1', gradeLevels: ['7'] } as any), makeMockCourse({ courseId: 'c2', gradeLevels: ['7'] } as any)],
        hasMore: false,
      });
      await expect(service.bulkCreateByGrade(dto, mockContext)).rejects.toMatchObject({ response: { code: 'BULK_SECTIONS_COURSE_AMBIGUOUS' } });
    });

    it('404s when no course carries the grade', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      await expect(service.bulkCreateByGrade(dto, mockContext)).rejects.toMatchObject({ response: { code: 'BULK_SECTIONS_COURSE_NOT_FOUND' } });
    });
  });

  // ------------------------------------------
  // getSection
  // ------------------------------------------
  describe('getSection', () => {
    it('should return a section by ID', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());

      const result = await service.getSection('section-001', 'school-001', mockContext);

      expect(result.sectionId).toBe('section-001');
      expect(result.sectionNumber).toBe('001');
    });

    describe('#1720 — concurrent edits', () => {
      it('two edits against the same read: the second, with a stale expectedVersion, is refused', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection({ version: 2 }));
        await expect(service.updateSection('section-001', 'school-001', { sectionName: 'B', expectedVersion: 1 }, mockContext))
          .rejects.toMatchObject({ response: { code: 'SECTION_VERSION_CONFLICT', meta: { currentVersion: 2 } } });
        expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
      });

      it('the current version is accepted, and the response carries the new version', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection({ version: 2 }));
        mockDynamoDBClient.updateItem.mockResolvedValue(makeMockSection({ sectionName: 'B', version: 3 }));
        const r = await service.updateSection('section-001', 'school-001', { sectionName: 'B', expectedVersion: 2 }, mockContext);
        expect(r.version).toBe(3);
        expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).toMatchObject({ ':currentVersion': 2 });
      });

      it('an edit that loses the write race between read and write is a 409, not a 500', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection({ version: 2 }));
        mockDynamoDBClient.updateItem.mockRejectedValue(Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' }));
        await expect(service.updateSection('section-001', 'school-001', { sectionName: 'B' }, mockContext))
          .rejects.toMatchObject({ response: { code: 'SECTION_VERSION_CONFLICT' } });
      });

      it('an edit without expectedVersion still works (clients move to sending it)', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection({ version: 2 }));
        mockDynamoDBClient.updateItem.mockResolvedValue(makeMockSection({ sectionName: 'B', version: 3 }));
        await expect(service.updateSection('section-001', 'school-001', { sectionName: 'B' }, mockContext)).resolves.toBeDefined();
      });
    });

    it('should throw NotFoundException if section does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(service.getSection('nonexistent', 'school-001', mockContext))
        .rejects.toThrow(NotFoundException);
    });
  });

  // ------------------------------------------
  // listSections
  // ------------------------------------------
  describe('listSections', () => {
    it('leaves deleted classrooms out of the list and its count unless the caller asks for them', async () => {
      mockDynamoDBClient.queryGSIFilled = jest.fn().mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.countGSI = jest.fn().mockResolvedValue(0);
      await service.listSections('school-001', mockContext, 50);
      const filter = mockDynamoDBClient.queryGSIFilled.mock.calls.at(-1).find((a: unknown) => typeof a === 'string' && a.includes('courseId'));
      expect(filter).toContain('(attribute_not_exists(isActive) OR isActive <> :deleted)');
      expect(mockDynamoDBClient.countGSI.mock.calls.at(-1)).toContain(filter);

      await service.listSections('school-001', mockContext, 50, undefined, { isActive: false });
      const asked = mockDynamoDBClient.queryGSIFilled.mock.calls.at(-1).find((a: unknown) => typeof a === 'string' && a.includes('courseId'));
      expect(asked).toContain('isActive = :isActive');
      expect(asked).not.toContain(':deleted');
    });

    it('search matches section, course and teacher names across reads and resumes after the last row', async () => {
      const rows = Array.from({ length: 450 }, (_, i) => ({
        tenantId: 'tenant-001', entityKey: `SECTION#${i}`, gsi1pk: GSIKeyBuilder.schoolScope('tenant-001', 'school-001'), gsi1sk: `SECTION#${String(i).padStart(4, '0')}`,
        sectionId: `sec-${i}`, courseId: 'c', sectionName: i % 100 === 7 ? `Grade ${i} Rosé` : `Grade ${i}`,
        courseName: i === 401 ? 'Nepali Rose' : 'Maths', schoolId: 'school-001',
      }));
      mockDynamoDBClient.queryGSI.mockImplementation(async (_c, _i, _pk, _sk, _op, _f, _v, _n, limit: number, _fwd, startKey?: { entityKey: string }) => {
        const from = startKey ? rows.findIndex(r => r.entityKey === startKey.entityKey) + 1 : 0;
        const items = rows.slice(from, from + limit);
        const more = from + limit < rows.length;
        const last = items[items.length - 1];
        return {
          items,
          hasMore: more,
          lastEvaluatedKey: more ? Buffer.from(JSON.stringify({ tenantId: last.tenantId, entityKey: last.entityKey, gsi1pk: last.gsi1pk, gsi1sk: last.gsi1sk })).toString('base64') : undefined,
        };
      });
      const first = await service.listSections('school-001', mockContext, 3, undefined, { search: 'ROSE' });
      expect(first.items.map(s => s.sectionId)).toEqual(['sec-7', 'sec-107', 'sec-207']);
      expect(first.hasMore).toBe(true);
      const second = await service.listSections('school-001', mockContext, 3, first.lastEvaluatedKey, { search: 'rose' });
      expect(second.items.map(s => s.sectionId)).toEqual(['sec-307', 'sec-401', 'sec-407']);
      expect(second.hasMore).toBe(true);
      const third = await service.listSections('school-001', mockContext, 3, second.lastEvaluatedKey, { search: 'rose' });
      expect(third.items).toEqual([]);
      expect(third.hasMore).toBe(false);
    });

    it('search matches the section number too', async () => {
      const row = (i: number, sectionNumber: string) => ({
        tenantId: 'tenant-001', entityKey: `SECTION#${i}`, gsi1pk: GSIKeyBuilder.schoolScope('tenant-001', 'school-001'), gsi1sk: `SECTION#${i}`,
        sectionId: `sec-${i}`, courseId: 'c', sectionNumber, sectionName: 'Grade 5', courseName: 'Maths', schoolId: 'school-001',
      });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [row(1, '001'), row(2, 'B-07'), row(3, '003')], hasMore: false });
      const page = await service.listSections('school-001', mockContext, 10, undefined, { search: 'b-07' });
      expect(page.items.map(s => s.sectionId)).toEqual(['sec-2']);
    });

    it('should return a dense paginated list with an authoritative total', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({
        items: [
          makeMockSection({ sectionId: 's1', sectionNumber: '001' }),
          makeMockSection({ sectionId: 's2', sectionNumber: '002' }),
        ],
        hasMore: false,
        lastEvaluatedKey: undefined,
      });
      mockDynamoDBClient.countGSI.mockResolvedValue(2);

      const result = await service.listSections('school-001', mockContext);

      expect(result.items).toHaveLength(2);
      expect(result.hasMore).toBe(false);
      expect(result.total).toBe(2);
    });

    it('should pass courseId filter to the dense query', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.countGSI.mockResolvedValue(0);

      await service.listSections('school-001', mockContext, 50, undefined, {
        courseId: 'course-001',
      });

      expect(mockDynamoDBClient.queryGSIFilled).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        expect.any(String),
        'SECTION#',
        'begins_with',
        expect.stringContaining('courseId = :courseId'),
        expect.objectContaining({ ':courseId': 'course-001' }),
        undefined,
        50,
        true,
        undefined,
      );
    });

    it('should pass teacherId filter to the dense query', async () => {
      mockDynamoDBClient.queryGSIFilled.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.countGSI.mockResolvedValue(0);

      await service.listSections('school-001', mockContext, 50, undefined, {
        teacherId: 'teacher-001',
      });

      expect(mockDynamoDBClient.queryGSIFilled).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        expect.any(String),
        'SECTION#',
        'begins_with',
        expect.stringContaining('primaryTeacherId = :teacherId'),
        expect.objectContaining({ ':teacherId': 'teacher-001' }),
        undefined,
        50,
        true,
        undefined,
      );
    });
  });

  // ------------------------------------------
  // updateSection
  // ------------------------------------------
  describe('updateSection', () => {
    it('should update a section successfully', async () => {
      const existing = makeMockSection();
      const updated = makeMockSection({
        sectionName: 'Morning Section',
        version: 2,
      });

      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.updateItem.mockResolvedValue(updated);

      const dto: UpdateSectionDto = { sectionName: 'Morning Section' };
      const result = await service.updateSection('section-001', 'school-001', dto, mockContext);

      expect(result.sectionName).toBe('Morning Section');
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-001',
        'SECTION#school-001#section-001',
        expect.stringContaining('SET'),
        expect.objectContaining({ ':sectionName': 'Morning Section' }),
        'version = :currentVersion',
      );
      expect(mockEventsService.publishSectionUpdated).toHaveBeenCalled();
    });

    it('should throw NotFoundException if section does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      const dto: UpdateSectionDto = { sectionName: 'New Name' };
      await expect(service.updateSection('nonexistent', 'school-001', dto, mockContext))
        .rejects.toThrow(NotFoundException);
    });

    it('should validate new teacher if primaryTeacherId changed', async () => {
      const existing = makeMockSection();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      // updateSection resolves the new teacher via getStaff inside try/catch and
      // throws NotFound on failure (getStaffIfExists is co-teacher only).
      mockIdentityClient.getStaff.mockRejectedValueOnce(new Error('not found'));

      const dto: UpdateSectionDto = { primaryTeacherId: 'new-teacher' };
      await expect(service.updateSection('section-001', 'school-001', dto, mockContext))
        .rejects.toThrow(NotFoundException);
    });

    it('should not validate teacher if unchanged', async () => {
      const existing = makeMockSection();
      const updated = makeMockSection({ maxEnrollment: 35, version: 2 });

      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.updateItem.mockResolvedValue(updated);

      const dto: UpdateSectionDto = { maxEnrollment: 35 };
      await service.updateSection('section-001', 'school-001', dto, mockContext);

      expect(mockIdentityClient.getStaffIfExists).not.toHaveBeenCalled();
    });

    it('should check uniqueness if sectionNumber changed', async () => {
      const existing = makeMockSection();
      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [makeMockSection({ sectionId: 'section-002', sectionNumber: '002' })],
        hasMore: false,
      });

      const dto: UpdateSectionDto = { sectionNumber: '002' };
      await expect(service.updateSection('section-001', 'school-001', dto, mockContext))
        .rejects.toThrow(ConflictException);
    });

    it('should update GSI1SK when sectionNumber changes', async () => {
      const existing = makeMockSection();
      const updated = makeMockSection({ sectionNumber: '003', version: 2 });

      mockDynamoDBClient.getItem.mockResolvedValue(existing);
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.updateItem.mockResolvedValue(updated);

      const dto: UpdateSectionDto = { sectionNumber: '003' };
      await service.updateSection('section-001', 'school-001', dto, mockContext);

      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.any(String),
        expect.stringContaining('gsi1sk = :gsi1sk'),
        expect.objectContaining({ ':gsi1sk': 'SECTION#course-001#003' }),
        expect.any(String),
      );
    });

    it('rejects shrinking capacity below the number of students already assigned', async () => {
      const existing = makeMockSection({ currentEnrollment: 10 });
      mockDynamoDBClient.getItem.mockResolvedValue(existing);

      const dto: UpdateSectionDto = { maxEnrollment: 5 };
      await expect(service.updateSection('section-001', 'school-001', dto, mockContext))
        .rejects.toThrow(BadRequestException);
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });
  });

  // ------------------------------------------
  // deleteSection
  // ------------------------------------------
  describe('deleteSection', () => {
    it('should soft-delete a section with no enrolled students', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      mockDynamoDBClient.updateItem.mockResolvedValue(undefined);

      await service.deleteSection('section-001', 'school-001', mockContext);

      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-001',
        'SECTION#school-001#section-001',
        expect.stringContaining('isActive = :isActive'),
        expect.objectContaining({ ':isActive': false }),
      );
      expect(mockEventsService.publishSectionDeleted).toHaveBeenCalledWith(
        'tenant-001',
        'section-001',
        'course-001',
        'school-001',
      );
    });

    it('should throw NotFoundException if section does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(service.deleteSection('nonexistent', 'school-001', mockContext))
        .rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException if section has enrolled students', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(
        makeMockSection({ currentEnrollment: 15 }),
      );

      await expect(service.deleteSection('section-001', 'school-001', mockContext))
        .rejects.toThrow(BadRequestException);

      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('should not block on event publishing failure', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      mockDynamoDBClient.updateItem.mockResolvedValue(undefined);
      mockEventsService.publishSectionDeleted.mockRejectedValue(new Error('EventBridge down'));

      await expect(service.deleteSection('section-001', 'school-001', mockContext))
        .resolves.toBeUndefined();
    });
  });

  // ------------------------------------------
  // ACAD-3.B09: meetings, staff positions, effective date
  // ------------------------------------------
  describe('classroom form fields (ACAD-3.B09)', () => {
    const P1 = '7c0d4e6f-8091-4a2b-b3c4-e6f7a8b9c0d1';
    beforeEach(() => {
      mockIdentityClient.validateSchoolExists.mockResolvedValue(true);
      mockIdentityClient.getStaffIfExists.mockResolvedValue({ firstName: 'John', lastSurname: 'Smith', employmentStatus: 'active' });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
    });

    it('stores meetings, staff with positions, environment and language, and derives the co-teachers', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse());
      const result = await service.createSection({
        ...mockCreateDto,
        meetings: [{ dayOfWeek: 0, classPeriodId: P1 }],
        staff: [{ staffId: 'teacher-001', classroomPosition: 'TeacherOfRecord' }, { staffId: 'teacher-002', classroomPosition: 'SupportTeacher' }],
        educationalEnvironment: 'Laboratory',
        instructionLanguage: 'nep',
      }, mockContext);
      const stored = mockDynamoDBClient.putItem.mock.calls[0][1];
      expect(stored).toMatchObject({
        coTeacherIds: ['teacher-002'], meetings: [{ dayOfWeek: 0, classPeriodId: P1 }], educationalEnvironment: 'Laboratory', instructionLanguage: 'nep',
      });
      expect(result.staff).toEqual(stored.staff);
      expect(mockIdentityClient.getStaffIfExists).toHaveBeenCalledWith('teacher-002', expect.anything());
    });

    describe('staff who have left (#1730 FE#1130)', () => {
      const left = (employmentStatus: string) => ({ firstName: 'Asha', lastSurname: 'Rai', employmentStatus });

      it('refuses a teacher of record whose employment ended, with the staff id and status', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse());
        mockIdentityClient.getStaff.mockResolvedValueOnce(left('resigned'));
        const err = await service.createSection({ ...mockCreateDto, primaryTeacherId: 'teacher-001' }, mockContext).catch((e) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect(err.getResponse()).toMatchObject({ code: 'STAFF_EMPLOYMENT_ENDED', staffId: 'teacher-001', employmentStatus: 'resigned' });
        expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
      });

      it('refuses a co-teacher who has left', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse());
        mockIdentityClient.getStaffIfExists.mockResolvedValueOnce(left('terminated'));
        await expect(service.createSection({ ...mockCreateDto, coTeacherIds: ['teacher-002'] }, mockContext)).rejects.toMatchObject({ response: { code: 'STAFF_EMPLOYMENT_ENDED' } });
      });

      it('lets a teacher on leave be given a classroom', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse());
        mockIdentityClient.getStaff.mockResolvedValueOnce(left('on_leave'));
        await expect(service.createSection({ ...mockCreateDto, primaryTeacherId: 'teacher-001' }, mockContext)).resolves.toBeDefined();
      });
    });

    describe('class periods against bells and hours (#1752, #1763)', () => {
      const MORNING = '11111111-1111-4111-8111-111111111111';
      const DAY = '22222222-2222-4222-8222-222222222222';
      const periods = [
        { periodId: MORNING, schoolId: 'school-001', classPeriodName: 'Morning 1', startTime: '06:00', endTime: '06:40' },
        { periodId: DAY, schoolId: 'school-001', classPeriodName: 'Day 1', startTime: '12:15', endTime: '12:55' },
      ];
      const bell = (name: string, grades: string[], ids: string[], extra = {}) => ({
        bellScheduleName: name, gradeLevels: grades, startTime: '06:00', endTime: '17:00', isActive: true, dayType: 'regular',
        effectiveDate: '2026-01-01', classPeriods: ids.map((classPeriodId) => ({ classPeriodId })), ...extra,
      });
      beforeEach(() => {
        mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse());
        mockIdentityClient.listClassPeriods.mockResolvedValue(periods);
        mockIdentityClient.getSchoolConfiguration.mockResolvedValue({ startTime: '10:00', endTime: '16:00', schoolDays: [0, 1, 2, 3, 4, 5] });
      });
      afterEach(() => {
        mockIdentityClient.listBellSchedules.mockResolvedValue([]);
        mockIdentityClient.listClassPeriods.mockResolvedValue([]);
        mockIdentityClient.getSchoolConfiguration.mockResolvedValue({ schoolDays: [0, 1, 2, 3, 4, 5] });
      });

      it('accepts every meeting inside its shift bell even when school hours are narrower', async () => {
        mockIdentityClient.listBellSchedules.mockResolvedValue([bell('Morning shift', ['9', '10'], [MORNING])]);
        await expect(service.createSection({
          ...mockCreateDto, gradeLevel: '9', meetings: [{ dayOfWeek: 0, classPeriodId: MORNING }, { dayOfWeek: 1, classPeriodId: MORNING }],
        }, mockContext)).resolves.toBeDefined();
      });

      it('checks every meeting, not just the first, against school hours', async () => {
        await expect(service.createSection({
          ...mockCreateDto, gradeLevel: '9', meetings: [{ dayOfWeek: 0, classPeriodId: DAY }, { dayOfWeek: 1, classPeriodId: MORNING }],
        }, mockContext)).rejects.toMatchObject({ response: { code: 'SECTION_PERIOD_OUTSIDE_HOURS', meta: { classPeriodId: MORNING, periodName: 'Morning 1' } } });
      });

      it('refuses a period outside the bell its grade follows, naming the period and the bell', async () => {
        mockIdentityClient.listBellSchedules.mockResolvedValue([
          bell('Morning shift', ['9', '10'], [MORNING]),
          bell('Day shift', ['1', '2'], [DAY]),
        ]);
        await expect(service.createSection({
          ...mockCreateDto, gradeLevel: '9', meetings: [{ dayOfWeek: 0, classPeriodId: DAY }],
        }, mockContext)).rejects.toMatchObject({
          response: { code: 'SECTION_PERIOD_OUTSIDE_BELL', meta: { classPeriodIds: [DAY], bellScheduleName: 'Morning shift' } },
        });
        expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
      });

      it('lets a grade with no bell of its own, or a bell that lists no periods, take any period', async () => {
        mockIdentityClient.listBellSchedules.mockResolvedValue([bell('Day shift', ['1', '2'], [DAY])]);
        await expect(service.createSection({ ...mockCreateDto, gradeLevel: '9', meetings: [{ dayOfWeek: 0, classPeriodId: DAY }] }, mockContext))
          .resolves.toBeDefined();
      });
    });

    it('refuses a staff list whose teacher of record is not primaryTeacherId, before writing', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockCourse());
      await expect(service.createSection({
        ...mockCreateDto, staff: [{ staffId: 'teacher-009', classroomPosition: 'TeacherOfRecord' }],
      }, mockContext)).rejects.toMatchObject({ response: { code: 'SECTION_STAFF_CONFLICT' } });
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('a legacy classroom reads its teachers as staff with positions and no meetings', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection({ coTeacherIds: ['teacher-002'] }));
      const dto = await service.getSection('section-001', 'school-001', mockContext);
      expect(dto.staff).toEqual([
        { staffId: 'teacher-001', classroomPosition: 'TeacherOfRecord' },
        { staffId: 'teacher-002', classroomPosition: 'AssistantTeacher' },
      ]);
      expect(dto.meetings).toEqual([]);
    });

    it('a teacher change from an effective date ends the old assignment the day before and keeps the id fields in step', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockSection({ version: 2 }));
      await service.updateSection('section-001', 'school-001', {
        staff: [{ staffId: 'teacher-003', classroomPosition: 'TeacherOfRecord' }], effectiveDate: '2026-11-01',
      }, mockContext);
      const [, , , expr, values, condition] = mockDynamoDBClient.updateItem.mock.calls[0];
      expect(expr).toContain('staff = :staff');
      expect(values).toMatchObject({
        ':primaryTeacherId': 'teacher-003',
        ':coTeacherIds': [],
        ':staff': [{ staffId: 'teacher-003', classroomPosition: 'TeacherOfRecord', beginDate: '2026-11-01' }],
        ':staffHistory': [{ staffId: 'teacher-001', classroomPosition: 'TeacherOfRecord', endDate: '2026-10-31' }],
      });
      expect(condition).toBe('version = :currentVersion');
    });

    it('refuses newly adding a teacher who has left, and leaves the classroom unchanged (FE#1130)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      mockIdentityClient.getStaffIfExists.mockResolvedValueOnce({ firstName: 'Asha', lastSurname: 'Rai', employmentStatus: 'retired' });
      await expect(service.updateSection('section-001', 'school-001', {
        staff: [{ staffId: 'teacher-003', classroomPosition: 'TeacherOfRecord' }], effectiveDate: '2026-11-01',
      }, mockContext)).rejects.toMatchObject({ response: { code: 'STAFF_EMPLOYMENT_ENDED', staffId: 'teacher-003' } });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it("today's full-body PATCH with the same teachers and period writes no staff or timetable change", async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection({ classPeriodId: P1 }));
      mockDynamoDBClient.updateItem.mockResolvedValue(makeMockSection({ version: 2 }));
      await service.updateSection('section-001', 'school-001', {
        sectionNumber: '001', sectionName: '', primaryTeacherId: 'teacher-001', coTeacherIds: [], classPeriodId: P1, maxEnrollment: 30,
      }, mockContext);
      const expr = mockDynamoDBClient.updateItem.mock.calls[0][3];
      expect(expr).not.toContain('staff');
      expect(expr).not.toContain('meetings');
    });

    it('refuses an effective date in the future', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
      await expect(service.updateSection('section-001', 'school-001', { primaryTeacherId: 'teacher-003', effectiveDate: '2999-01-01' }, mockContext))
        .rejects.toMatchObject({ response: { code: 'SECTION_EFFECTIVE_DATE_IN_FUTURE' } });
    });
  });
});

describe('a classroom save judges by the school\'s day', () => {
  afterEach(() => jest.useRealTimers());

  async function service() {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        SectionsService,
        { provide: DynamoDBClientService, useValue: mockDynamoDBClient },
        { provide: AcademicsEventsService, useValue: mockEventsService },
        { provide: IdentityClientService, useValue: mockIdentityClient },
        { provide: DataScopeService, useValue: mockDataScopeService },
        { provide: SectionRulesService, useValue: { assertSave: jest.fn(), schoolDays: jest.fn().mockResolvedValue([1]), periodDetails: jest.fn().mockResolvedValue({ names: new Map(), periods: [{ periodId: 'p9', startTime: '18:00', endTime: '18:45' }] }) } },
      ],
    }).compile();
    mockIdentityClient.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');
    return module.get<SectionsService>(SectionsService);
  }
  afterAll(() => mockIdentityClient.getTenantTimezone.mockResolvedValue(null));

  it('a teacher change with no effective date takes effect on the school day', async () => {
    const svc = await service();
    mockDynamoDBClient.getItem.mockResolvedValue(makeMockSection());
    mockDynamoDBClient.updateItem.mockResolvedValue(makeMockSection({ version: 2 }));
    await svc.updateSection('section-001', 'school-001', { primaryTeacherId: 'teacher-002' }, mockContext);
    expect(JSON.stringify(mockDynamoDBClient.updateItem.mock.calls[0][4])).toContain('"beginDate":"2026-12-16"');
  });

  it('a bell that ended yesterday, school time, no longer lets a period outside school hours in', async () => {
    const svc = await service();
    mockIdentityClient.getSchoolConfiguration.mockResolvedValueOnce({ startTime: '10:00', endTime: '16:00', schoolDays: [1] });
    mockIdentityClient.listBellSchedules.mockResolvedValueOnce([{ gradeLevels: ['9'], startTime: '17:00', endTime: '20:00', endDate: '2026-12-15' }]);
    await expect(svc.createSection({ ...mockCreateDto, classPeriodId: 'p9' }, mockContext))
      .rejects.toMatchObject({ response: { code: 'SECTION_PERIOD_OUTSIDE_HOURS' } });
  });
});
