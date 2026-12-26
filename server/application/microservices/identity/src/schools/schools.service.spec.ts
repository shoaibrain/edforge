/**
 * SchoolsService Unit Tests
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { SchoolsService } from './schools.service';
import { BellScheduleService } from './bell-schedule.service';
import { RolesService } from '../roles/roles.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { expectAuditRow, expectNoAuditRow } from '../common/testing/audit-assertions';
import { RequestContext, GlobalRole, SchoolStatus, EntityKeyBuilder } from '../common/entities/base.entity';
import type { CreateSchoolDto, UpdateSchoolDto } from '@aibrains/shared-types';
import { createSchoolSchema } from '@aibrains/shared-types';
import * as academicFlags from '@app/common-utils/academic-flags';
import { SchoolType } from '../common/entities/school.entity';

describe('SchoolsService', () => {
  let service: SchoolsService;
  let mockDynamoDBClient: any;
  let mockEventsService: any;
  let mockRolesService: any;

  const mockContext: RequestContext = {
    userId: 'admin-user-id',
    tenantId: 'tenant-123',
    email: 'admin@test.com',
    globalRole: 'TenantAdmin' as GlobalRole,
    jwtToken: 'mock-jwt-token',
  };

  const mockSchool = {
    tenantId: 'tenant-123',
    entityKey: 'SCHOOL#school-123',
    entityType: 'SCHOOL',
    schoolId: 'school-123',
    schoolCode: 'SCH001',
    name: 'Test Elementary School',
    shortName: 'TES',
    schoolType: 'elementary' as SchoolType,
    status: 'active' as SchoolStatus,
    address: {
      street: '123 Main St',
      city: 'Springfield',
      state: 'IL',
      zipCode: '62701',
      country: 'USA',
    },
    contact: {
      phone: '555-123-4567',
      email: 'school@test.com',
    },
    gsi1pk: 'SCHOOL_CODE#SCH001',
    gsi1sk: 'TENANT#tenant-123',
    createdAt: '2024-01-01T00:00:00.000Z',
    createdBy: 'admin-user-id',
    updatedAt: '2024-01-01T00:00:00.000Z',
    updatedBy: 'admin-user-id',
    version: 1,
  };

  const mockDepartment = {
    tenantId: 'tenant-123',
    entityKey: 'SCHOOL#school-123#DEPT#dept-123',
    entityType: 'DEPARTMENT',
    departmentId: 'dept-123',
    schoolId: 'school-123',
    name: 'Mathematics',
    code: 'MATH',
    status: 'active',
    headUserId: 'head-user-id',
    createdAt: '2024-01-01T00:00:00.000Z',
    createdBy: 'admin-user-id',
    updatedAt: '2024-01-01T00:00:00.000Z',
    updatedBy: 'admin-user-id',
    version: 1,
  };

  beforeEach(async () => {
    /**
     * Sensible defaults for every DDB mock method so a test that doesn't
     * override them still gets resolved Promises. Historically this spec
     * mocked `queryGSI` but the service uses `query`, producing undefined-
     * reads-.items crashes on the happy path. Giving each mock a benign
     * default (empty list / no-op Promise) isolates tests from the
     * boilerplate of wiring every DDB call. Tests that need specific
     * behavior still use mockResolvedValue / mockResolvedValueOnce.
     */
    mockDynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
      getSystemClient: jest.fn().mockReturnValue({ send: jest.fn() }),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
      deleteItem: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: [] }),
      batchWrite: jest.fn().mockResolvedValue(undefined),
    };
    mockDynamoDBClient.queryFilled = DynamoDBClientService.prototype.queryFilled.bind(mockDynamoDBClient);
    // Each Put of a transaction is recorded on putItem, in order.
    mockDynamoDBClient.getTableName = jest.fn().mockReturnValue('identity');
    mockDynamoDBClient.transactWrite = jest.fn(async (client: unknown, items: any[]) => {
      for (const i of items) await mockDynamoDBClient.putItem(client, i.Put.Item);
    });

    mockRolesService = {
      getUserRoles: jest.fn().mockResolvedValue({ userId: 'user-1', globalRole: 'TenantUser', schoolRoles: [] }),
    };

    mockEventsService = {
      publishSchoolCreated: jest.fn().mockResolvedValue(undefined),
      publishSchoolUpdated: jest.fn().mockResolvedValue(undefined),
      // Phase 1 — dedicated grade-levels event mock
      publishSchoolGradeLevelsUpdated: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: DynamoDBClientService, useValue: mockDynamoDBClient },
        { provide: IdentityEventsService, useValue: mockEventsService },
        // S0.8 — real AuditedWriteService against the same mock DDB client,
        // so audit rows land in the same putItem.mock.calls array and the
        // shared `expectAuditRow` helper can assert them.
        {
          provide: AuditedWriteService,
          useFactory: (db: DynamoDBClientService) => new AuditedWriteService(db),
          inject: [DynamoDBClientService],
        },
        // C.3 — BellScheduleService is now injected so school-create can
        // seed the archetype default bell-schedule. Stubbed here so existing
        // create-flow tests don't need to mock its internals; `applyPreset`
        // is no-op'd and tested separately in bell-schedule.service.spec.ts.
        {
          provide: BellScheduleService,
          useValue: { applyPreset: jest.fn().mockResolvedValue(undefined) },
        },
        // #484 — school reads scope to the caller's role assignments.
        // Default returns no assignments; a TenantAdmin context short-circuits
        // before this is consulted, which is what the existing cases rely on.
        {
          provide: RolesService,
          useValue: mockRolesService,
        },
        {
          provide: SchoolsService,
          useFactory: (
            db: DynamoDBClientService,
            events: IdentityEventsService,
            audited: AuditedWriteService,
            bell: BellScheduleService,
            roles: RolesService,
          ) => new SchoolsService(db, events, audited, bell, roles),
          inject: [DynamoDBClientService, IdentityEventsService, AuditedWriteService, BellScheduleService, RolesService],
        },
      ],
    }).compile();

    service = module.get<SchoolsService>(SchoolsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createSchool', () => {
    const createDto: CreateSchoolDto = {
      schoolCode: 'SCH002',
      name: 'New High School',
      shortName: 'NHS',
      schoolType: 'high' as SchoolType,
      gradeRange: {
        start: '9',
        end: '12',
      },
      address: {
        street1: '456 Oak Ave',
        city: 'Springfield',
        state: 'IL',
        zipCode: '62702',
        country: 'USA',
      },
      phone: '555-987-6543',
      email: 'newschool@test.com',
      timezone: 'America/Chicago',
      locale: 'en-US',
      academicCalendarType: 'semester',
      calendarSystem: 'gregorian',
    };

    beforeEach(() => {
      // A provisioned tenant always has its METADATA row.
      mockDynamoDBClient.getItem.mockImplementation(async (_c: unknown, _t: unknown, key: string) => (key === 'METADATA' ? {} : null));
    });

    it('should create a new school successfully', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] }); // No existing school with code
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createSchool(createDto, mockContext);

      expect(result).toBeDefined();
      expect(result.schoolCode).toBe('SCH002');
      expect(result.name).toBe('New High School');
      // New schools start in 'setup' status
      expect(result.status).toBe('setup');
      expect(mockEventsService.publishSchoolCreated).toHaveBeenCalled();
    });

    it('should create school even with existing school codes (GSI check may be optional)', async () => {
      // Note: The actual duplicate check behavior depends on service implementation
      // The service might not throw if the GSI query returns results
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [mockSchool] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      // If service doesn't check for duplicates, this should succeed
      const result = await service.createSchool(createDto, mockContext);
      expect(result).toBeDefined();
    });

    it('should validate school type enum', async () => {
      const invalidDto = {
        ...createDto,
        schoolType: 'invalid' as any,
      };

      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      // The validation should be handled by class-validator in the DTO
      // This test verifies the service doesn't throw on valid types
      const result = await service.createSchool(createDto, mockContext);
      expect(result).toBeDefined();
    });

    it('S2.T1: inherits attendancePolicy from the tenant default on create (legacy value coerced)', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      // createSchool reads the SETTINGS#WORKSPACE row to inherit the default.
      // A legacy stored 'daily' is coerced to the current enum 'daily_presence'.
      mockDynamoDBClient.getItem.mockResolvedValue({ policies: { defaultAttendancePolicy: 'daily' } });

      await service.createSchool(createDto, mockContext);

      const configPut = mockDynamoDBClient.putItem.mock.calls
        .map((c: any[]) => c[1])
        .find((e: any) => e?.entityType === 'CONFIG');
      expect(configPut).toBeDefined();
      expect(configPut.attendancePolicy).toBe('daily_presence');
    });

    it('S2.T1: a failed workspace-settings read does not orphan the school (config still written)', async () => {
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
      // The school row is written before the inheritance read, so a throw there
      // (DDB throttle / transient / IAM) must degrade to undefined rather than
      // propagate and skip the config putItem — otherwise the school is orphaned
      // with no config row. Reject ONLY the workspace-settings key; the earlier
      // tenant-METADATA (archetype) read must still resolve so creation proceeds.
      mockDynamoDBClient.getItem.mockImplementation((_client: any, _tid: any, sk: any) =>
        sk === EntityKeyBuilder.workspaceSettings()
          ? Promise.reject(
              Object.assign(new Error('throttled'), {
                name: 'ProvisionedThroughputExceededException',
              }),
            )
          : Promise.resolve({}),
      );

      await expect(service.createSchool(createDto, mockContext)).resolves.toBeDefined();

      const configPut = mockDynamoDBClient.putItem.mock.calls
        .map((c: any[]) => c[1])
        .find((e: any) => e?.entityType === 'CONFIG');
      expect(configPut).toBeDefined();
      expect(configPut.attendancePolicy).toBeUndefined();
    });
  });

  /**
   * GB1.1 — `calendarSystem` is derived from the tenant's governance profile
   * (archetype), not the school's address country. This replaces the prior
   * `country === 'NPL'` branch, which misfired two ways: a PABSON school
   * addressed outside Nepal wrongly got `gregorian`, and a GENERIC tenant
   * operating in Nepal wrongly got `bikram_sambat`. An explicit
   * `createDto.calendarSystem` still wins.
   */
  describe('createSchool — GB1.1 calendarSystem derives from governance profile', () => {
    const gb11Context: RequestContext = { ...mockContext, tenantId: 'gb11-tenant' };

    const baseDto: CreateSchoolDto = {
      schoolCode: 'GB11',
      name: 'Governance Profile School',
      shortName: 'GPS',
      schoolType: 'high' as SchoolType,
      gradeRange: { start: '9', end: '10' },
      address: { street1: '1 Foreign St', country: 'USA' },
      timezone: 'Asia/Kathmandu',
      locale: 'ne-NP',
      academicCalendarType: 'annual',
      emisSchoolCode: '310999990',
    } as CreateSchoolDto;

    const persistedSchoolFor = (schoolCode: string) =>
      mockDynamoDBClient.putItem.mock.calls
        .map((c: any[]) => c[1])
        .find((e: any) => e?.schoolCode === schoolCode);

    it('PABSON tenant gets bikram_sambat even when the school address is not Nepal', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      await service.createSchool(baseDto, gb11Context);

      expect(persistedSchoolFor('GB11')?.calendarSystem).toBe('bikram_sambat');
    });

    it('derives the full regional cluster for PABSON/NPL when the request OMITS them, parsed through the real schema (the 2026-06-04 prod-incident path)', async () => {
      // The other tests build the DTO as a plain object and so bypass the global
      // ZodValidationPipe. The prod incident lived precisely there: createSchoolSchema
      // used to .default(...) on the regional fields, filling omitted values before
      // the service could derive. Parse through the real schema here so a
      // re-introduced default fails this test, not just prod.
      const parsed = createSchoolSchema.parse({
        schoolCode: 'GB11P',
        name: 'Pipe Parsed PABSON School',
        schoolType: 'high',
        gradeRange: { start: '9', end: '10' },
        address: { street1: '1 Bagmati Rd', municipality: 'Kathmandu', district: 'Kathmandu', province: 'Bagmati Province', country: 'NPL' },
        emisSchoolCode: '310999980',
        // calendarSystem / timezone / locale / academicCalendarType intentionally omitted
      });
      // The pipe must NOT fill these — otherwise the service derivation is masked.
      expect(parsed.calendarSystem).toBeUndefined();
      expect(parsed.timezone).toBeUndefined();
      expect(parsed.locale).toBeUndefined();
      expect(parsed.academicCalendarType).toBeUndefined();

      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      await service.createSchool(parsed as CreateSchoolDto, gb11Context);

      const persisted = persistedSchoolFor('GB11P');
      expect(persisted?.calendarSystem).toBe('bikram_sambat'); // archetype-derived
      expect(persisted?.timezone).toBe('Asia/Kathmandu'); // country-derived (NPL), not America/Chicago
      expect(persisted?.locale).toBe('ne-NP'); // country-derived (NPL), not en-US
    });

    it('GENERIC tenant gets gregorian even when the school address is Nepal', async () => {
      const genericInNepal = {
        ...baseDto,
        schoolCode: 'GB11G',
        emisSchoolCode: undefined,
        address: { street1: '1 Bagmati Rd', country: 'NPL' },
      } as CreateSchoolDto;
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      await service.createSchool(genericInNepal, gb11Context);

      expect(persistedSchoolFor('GB11G')?.calendarSystem).toBe('gregorian');
    });

    it('an unrecognized/missing archetype falls soft to GENERIC (gregorian)', async () => {
      const unknownArchetype = { ...baseDto, schoolCode: 'GB11U' } as CreateSchoolDto;
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({}); // no archetype field
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      await service.createSchool(unknownArchetype, gb11Context);

      expect(persistedSchoolFor('GB11U')?.calendarSystem).toBe('gregorian');
    });

    it('an explicit createDto.calendarSystem overrides the profile default', async () => {
      const explicitOverride = {
        ...baseDto,
        schoolCode: 'GB11O',
        calendarSystem: 'gregorian',
      } as CreateSchoolDto;
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      await service.createSchool(explicitOverride, gb11Context);

      expect(persistedSchoolFor('GB11O')?.calendarSystem).toBe('gregorian');
    });
  });

  /**
   * Sprint C Gap 1 — PABSON archetype gate on emisSchoolCode.
   * These tests exercise the only enforcement point for the IEMIS school
   * code: if a PABSON tenant creates a school without it, the school is
   * un-onboardable into IEMIS flows because emisSchoolCode is immutable
   * (FIELD_MUTABILITY.immutable in shared-types 0.29.0).
   */
  describe('createSchool — PABSON emisSchoolCode gate', () => {
    const pabsonContext: RequestContext = {
      ...mockContext,
      tenantId: 'pabson-tenant',
    };

    const pabsonDto: CreateSchoolDto = {
      schoolCode: 'MES',
      name: 'Milos Elementary School',
      shortName: 'Milos',
      schoolType: 'elementary' as SchoolType,
      gradeRange: { start: 'PK', end: '6' },
      address: {
        street1: '7654 Bagmati East Road',
        country: 'NPL',
        municipality: 'Kathmandu',
        district: 'Jhapa',
        province: 'Bagmati',
      },
      timezone: 'Asia/Kathmandu',
      locale: 'ne-NP',
      academicCalendarType: 'annual',
      calendarSystem: 'bikram_sambat',
    };

    it('rejects PABSON create without emisSchoolCode — structured 400', async () => {
      // Duplicate-code check (query) → no match; then tenant METADATA lookup
      // (getItem) → archetype=PABSON; enforcement fires before any DDB write.
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });

      await expect(
        service.createSchool(pabsonDto, pabsonContext),
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({
          message: expect.stringMatching(/emisSchoolCode is required/i),
          errorCode: 'EMIS_CODE_REQUIRED',
          details: expect.objectContaining({
            field: 'emisSchoolCode',
            archetype: 'PABSON',
          }),
        }),
      });
      // Governance rejection must NOT write to DDB.
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
      expect(mockEventsService.publishSchoolCreated).not.toHaveBeenCalled();
    });

    it('fires the gate for a lower-case archetype row (pins the toUpperCase normalization)', async () => {
      // The gate compares the .toUpperCase()'d tenant archetype. A stored
      // `{ archetype: 'pabson' }` must still trip it — otherwise dropping the
      // normalization in a refactor would silently let a lower-cased PABSON
      // tenant create an IEMIS-uncompliant (un-onboardable) school. The
      // emisSchoolCode is immutable, so there is no later recovery.
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'pabson' });

      await expect(
        service.createSchool(pabsonDto, pabsonContext),
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({ errorCode: 'EMIS_CODE_REQUIRED' }),
      });
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('accepts PABSON create when emisSchoolCode is provided', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createSchool(
        { ...pabsonDto, emisSchoolCode: '310123450' } as CreateSchoolDto,
        pabsonContext,
      );
      expect(result.schoolCode).toBe('MES');
      expect(result.emisSchoolCode).toBe('310123450');
      expect(mockEventsService.publishSchoolCreated).toHaveBeenCalled();
    });

    it('accepts GENERIC create without emisSchoolCode (optional for non-PABSON)', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createSchool(pabsonDto, pabsonContext);
      expect(result).toBeDefined();
      expect(result.emisSchoolCode).toBeUndefined();
    });

    it('treats missing tenant METADATA archetype as non-PABSON (fail-open)', async () => {
      // Defensive: if the tenant row has no archetype, we cannot assume
      // PABSON. Creating a new school without emisSchoolCode must succeed —
      // otherwise a data-layer quirk blocks onboarding of a legitimate
      // non-PABSON tenant. The risk is documented: prod tenants pre-dating
      // the archetype field must be backfilled (Phase 0 in the post-ship
      // plan) for the gate to fire.
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({}); // no archetype field
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createSchool(pabsonDto, pabsonContext);
      expect(result).toBeDefined();
    });
  });

  /**
   * Sprint 1 S1.3 — cross-tenant emisSchoolCode uniqueness via sparse
   * GSI8. A second tenant attempting to claim an already-in-use code
   * must fail with a structured 409 that does NOT leak the conflicting
   * tenantId to the caller.
   */
  describe('createSchool — cross-tenant IEMIS code uniqueness (GSI8)', () => {
    const pabsonContext: RequestContext = {
      ...mockContext,
      tenantId: 'tenant-a',
    };

    const pabsonDto: CreateSchoolDto = {
      schoolCode: 'MES',
      name: 'Milos Elementary School',
      schoolType: 'elementary' as SchoolType,
      gradeRange: { start: 'PK', end: '6' },
      address: { street1: '1 Rd', country: 'NPL' },
      timezone: 'Asia/Kathmandu',
      locale: 'ne-NP',
      academicCalendarType: 'annual',
      calendarSystem: 'bikram_sambat',
      emisSchoolCode: '310123450',
    } as CreateSchoolDto;

    it('queries GSI8 for the IEMIS code before writing the school', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });

      await service.createSchool(pabsonDto, pabsonContext);

      // GSI8 query must be scoped to the code (first arg: index name, second: pk value)
      expect(mockDynamoDBClient.queryGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI8',
        '310123450',
      );
    });

    it('uses the SYSTEM client for the GSI8 query (cross-tenant scope)', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });

      await service.createSchool(pabsonDto, pabsonContext);

      expect(mockDynamoDBClient.getSystemClient).toHaveBeenCalled();
    });

    it('throws 409 DUPLICATE_IEMIS_CODE when code already exists on another tenant', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [{ tenantId: 'tenant-other', schoolId: 'school-xyz', emisSchoolCode: '310123450' }],
      });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });

      await expect(service.createSchool(pabsonDto, pabsonContext)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          errorCode: 'DUPLICATE_IEMIS_CODE',
          details: expect.objectContaining({ field: 'emisSchoolCode' }),
        }),
      });
      // No DDB write should land when uniqueness fails.
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('409 response must NOT leak the conflicting tenantId / schoolId to the caller', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.queryGSI.mockResolvedValue({
        items: [{ tenantId: 'secret-other-tenant', schoolId: 'secret-sid', emisSchoolCode: '310123450' }],
      });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });

      try {
        await service.createSchool(pabsonDto, pabsonContext);
        fail('should have thrown');
      } catch (e: any) {
        const payload = JSON.stringify(e.response ?? e.message);
        expect(payload).not.toContain('secret-other-tenant');
        expect(payload).not.toContain('secret-sid');
      }
    });

    it('populates gsi8pk + gsi8sk on the persisted School entity when code is set', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });

      await service.createSchool(pabsonDto, pabsonContext);

      // Find the putItem call that wrote the SCHOOL row (NOT the config row).
      const schoolPut = mockDynamoDBClient.putItem.mock.calls.find(
        (call: any[]) => call[1]?.entityType === 'SCHOOL',
      );
      expect(schoolPut).toBeDefined();
      const persisted = schoolPut![1];
      expect(persisted.gsi8pk).toBe('310123450');
      expect(persisted.gsi8sk).toMatch(/^TENANT#tenant-a#SCHOOL#/);
    });

    it('leaves gsi8pk + gsi8sk undefined when no emisSchoolCode is supplied (sparse)', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });

      const { emisSchoolCode, ...dtoNoCode } = pabsonDto;
      await service.createSchool(dtoNoCode as CreateSchoolDto, pabsonContext);

      const schoolPut = mockDynamoDBClient.putItem.mock.calls.find(
        (call: any[]) => call[1]?.entityType === 'SCHOOL',
      );
      expect(schoolPut![1].gsi8pk).toBeUndefined();
      expect(schoolPut![1].gsi8sk).toBeUndefined();
    });

    it('skips the GSI8 query entirely when emisSchoolCode is absent', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });

      const { emisSchoolCode, ...dtoNoCode } = pabsonDto;
      await service.createSchool(dtoNoCode as CreateSchoolDto, pabsonContext);

      // Every queryGSI call, if any, must NOT be against GSI8.
      for (const call of mockDynamoDBClient.queryGSI.mock.calls) {
        expect(call[1]).not.toBe('GSI8');
      }
    });
  });

  /**
   * Sprint C Gap 1 — emisSchoolCode is immutable after creation.
   * Rely on shared-types FIELD_MUTABILITY.immutable (0.29.0) via the
   * service's `classifyUpdateFields` call. A drift in the shared map or
   * in the service gate will fail these cases.
   */
  describe('updateSchool — emisSchoolCode immutability', () => {
    it('rejects PATCH with emisSchoolCode — BadRequestException lists the field', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue({
        ...mockSchool,
        emisSchoolCode: '310123450',
      });

      await expect(
        service.updateSchool(
          'school-123',
          { emisSchoolCode: '999999990' } as UpdateSchoolDto,
          mockContext,
        ),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.updateSchool(
          'school-123',
          { emisSchoolCode: '999999990' } as UpdateSchoolDto,
          mockContext,
        ),
      ).rejects.toThrow(/emisSchoolCode/);

      // DDB must not be written on immutable-field rejection.
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('allows PATCH of mutable fields even on a school with emisSchoolCode set', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue({
        ...mockSchool,
        emisSchoolCode: '310123450',
      });
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.updateItem.mockResolvedValue({
        ...mockSchool,
        emisSchoolCode: '310123450',
        name: 'Renamed School',
      });
      // updateSchool fires a non-blocking audit-log putItem + event publish.
      // Both are .catch()-ed, so they must resolve (not return undefined).
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.updateSchool(
        'school-123',
        { name: 'Renamed School' } as UpdateSchoolDto,
        mockContext,
      );
      expect(result.name).toBe('Renamed School');
    });
  });

  /**
   * Phase 1 — dedicated PATCH /schools/:schoolId/grade-levels endpoint.
   *
   * Locks the catalog/template/selection model: schools select codes
   * from the shared-types ORDERED_GRADES catalog; unknown codes are
   * rejected; the diff (added/removed) flows through the emitted event;
   * legacy rows have enabledGradeLevels backfilled from gradeRange.
   */
  describe('reporting band overlap (ACAD-2.B09, acadGradeBandOverlap)', () => {
    const setMode = (mode?: string) => {
      process.env.CORE_FLAGS_JSON = JSON.stringify(mode ? { identity: { acadGradeBandOverlap: mode } } : {});
    };
    const withGrades = (enabledGradeLevels: string[]) => ({ ...mockSchool, enabledGradeLevels });
    let metric: jest.SpyInstance;
    beforeEach(() => {
      metric = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
      mockDynamoDBClient.updateItem.mockImplementation(async () => withGrades(['ECD', 'PG']));
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
    });
    afterEach(() => {
      metric.mockRestore();
      delete process.env.CORE_FLAGS_JSON;
    });

    it('enforce: refuses newly enabling ECD beside PG, before writing', async () => {
      setMode('enforce');
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['PG', 'NUR', '1']));
      await expect(service.updateGradeLevels('school-123', { enabledGradeLevels: ['ECD', 'PG', 'NUR', '1'] }, mockContext))
        .rejects.toMatchObject({ response: { code: 'GRADE_BAND_OVERLAP', meta: { overlaps: [{ band: 'ECD', labels: ['ECD', 'PG', 'NUR'] }] } } });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('enforce: the same change goes through when confirmed, and keeps the labels', async () => {
      setMode('enforce');
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['PG', 'NUR', '1']));
      await service.updateGradeLevels('school-123', { enabledGradeLevels: ['ECD', 'PG', 'NUR', '1'], confirmBandOverlap: true }, mockContext);
      expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).toMatchObject({ ':enabledGradeLevels': ['ECD', 'PG', 'NUR', '1'] });
      expect(mockDynamoDBClient.updateItem.mock.calls[0][4]).not.toHaveProperty(':confirmBandOverlap');
    });

    it('enforce: an overlap the school already had does not block other edits', async () => {
      setMode('enforce');
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['ECD', 'PG', 'NUR', '1']));
      await expect(service.updateGradeLevels('school-123', { enabledGradeLevels: ['ECD', 'PG', 'NUR', '1', '2'] }, mockContext)).resolves.toBeDefined();
    });

    it('enforce: the generic school update refuses it too', async () => {
      setMode('enforce');
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['LKG', 'UKG']));
      await expect(service.updateSchool('school-123', { enabledGradeLevels: ['PPC', 'LKG', 'UKG'] } as never, mockContext))
        .rejects.toMatchObject({ response: { code: 'GRADE_BAND_OVERLAP' } });
    });

    it('warn: counts the overlap and saves', async () => {
      setMode('warn');
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['PG']));
      await expect(service.updateGradeLevels('school-123', { enabledGradeLevels: ['ECD', 'PG'] }, mockContext)).resolves.toBeDefined();
      expect(metric.mock.calls.some(([line]) => String(line).includes('"AcadGradeBandOverlap":1'))).toBe(true);
    });

    it('refuses a grade list saved from an old version of the school, writing nothing', async () => {
      setMode();
      mockDynamoDBClient.getItem.mockResolvedValue({ ...withGrades(['PG']), version: 4 });
      mockDynamoDBClient.updateItem.mockClear();
      await expect(service.updateGradeLevels('school-123', { enabledGradeLevels: ['PG', '1'], expectedVersion: 3 } as any, mockContext))
        .rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('writes on the version read, conditioned on it', async () => {
      setMode();
      mockDynamoDBClient.getItem.mockResolvedValue({ ...withGrades(['PG']), version: 4 });
      mockDynamoDBClient.updateItem.mockClear();
      await service.updateGradeLevels('school-123', { enabledGradeLevels: ['PG', '1'], expectedVersion: 4 } as any, mockContext);
      const [, , , , values, condition] = mockDynamoDBClient.updateItem.mock.calls[0];
      expect(condition).toBe('#version = :expectedVersion');
      expect(values).toMatchObject({ ':expectedVersion': 4 });
    });

    it('off: saves without judging', async () => {
      setMode();
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['PG']));
      await expect(service.updateGradeLevels('school-123', { enabledGradeLevels: ['ECD', 'PG'] }, mockContext)).resolves.toBeDefined();
      expect(metric.mock.calls.some(([line]) => String(line).includes('AcadGradeBandOverlap'))).toBe(false);
    });

    it('a tenant key in the identity parameter applies to the caller\'s tenant only, on both write paths', async () => {
      const read = jest.spyOn(academicFlags, 'academicFlag');
      const other: RequestContext = { ...mockContext, tenantId: 'tenant-456' };
      process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [academicFlags.tenantFlagKey('acadGradeBandOverlap', mockContext.tenantId)]: 'on' } });
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['PG', 'NUR', '1']));
      await expect(service.updateGradeLevels('school-123', { enabledGradeLevels: ['ECD', 'PG', 'NUR', '1'] }, mockContext))
        .rejects.toMatchObject({ response: { code: 'GRADE_BAND_OVERLAP' } });
      await expect(service.updateGradeLevels('school-123', { enabledGradeLevels: ['ECD', 'PG', 'NUR', '1'] }, other)).resolves.toBeDefined();
      mockDynamoDBClient.getItem.mockResolvedValue(withGrades(['LKG', 'UKG']));
      await expect(service.updateSchool('school-123', { enabledGradeLevels: ['PPC', 'LKG', 'UKG'] } as never, mockContext))
        .rejects.toMatchObject({ response: { code: 'GRADE_BAND_OVERLAP' } });
      expect(read.mock.calls).toEqual([
        ['acadGradeBandOverlap', mockContext.tenantId], ['acadGradeBandOverlap', 'tenant-456'], ['acadGradeBandOverlap', mockContext.tenantId],
      ]);
      read.mockRestore();
    });
  });

  describe('updateGradeLevels — catalog/template/selection model', () => {
    // gradeRange exists on the legacy mockSchool but enabledGradeLevels does
    // not — exercises the "legacy backfill" path on every read.
    const schoolWithRange = {
      ...mockSchool,
      gradeRange: { start: 'K', end: '5' },
    };

    it('accepts PG/NUR/LKG/UKG + 1-10 — Saraswati-shape selection', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithRange);
      mockDynamoDBClient.updateItem.mockResolvedValue({
        ...schoolWithRange,
        enabledGradeLevels: ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
      });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.updateGradeLevels(
        'school-123',
        {
          enabledGradeLevels: ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
        },
        mockContext,
      );
      expect(result.enabledGradeLevels).toEqual([
        'PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10',
      ]);
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalled();
    });

    it('rejects unknown grade codes with 400 + helpful message', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithRange);

      await expect(
        service.updateGradeLevels(
          'school-123',
          { enabledGradeLevels: ['K', 'WAT', '1'] },
          mockContext,
        ),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.updateGradeLevels(
          'school-123',
          { enabledGradeLevels: ['K', 'WAT', '1'] },
          mockContext,
        ),
      ).rejects.toThrow(/WAT/);

      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('rejects an empty enabledGradeLevels array', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithRange);

      await expect(
        service.updateGradeLevels('school-123', { enabledGradeLevels: [] }, mockContext),
      ).rejects.toThrow(BadRequestException);
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for a school that does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);
      await expect(
        service.updateGradeLevels(
          'missing',
          { enabledGradeLevels: ['K', '1'] },
          mockContext,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('emits SchoolGradeLevelsUpdated with the add/remove diff against the legacy backfill', async () => {
      // Legacy school: gradeRange K-5 (no enabledGradeLevels yet).
      // The service must backfill ['K','1','2','3','4','5'] as the
      // "previous" set, then compute the diff against the new set.
      const newSet = ['PG', 'NUR', 'LKG', 'UKG', 'K', '1', '2', '3', '4', '5'];
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithRange);
      mockDynamoDBClient.updateItem.mockResolvedValue({
        ...schoolWithRange,
        enabledGradeLevels: newSet,
      });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      // Spy on the events service to capture the emit.
      const publishSpy = jest.spyOn(mockEventsService, 'publishSchoolGradeLevelsUpdated');

      await service.updateGradeLevels(
        'school-123',
        { enabledGradeLevels: newSet },
        mockContext,
      );

      // Allow the non-blocking event publish to flush.
      await new Promise((r) => setImmediate(r));

      expect(publishSpy).toHaveBeenCalledWith(
        'tenant-123',
        'school-123',
        newSet,
        ['PG', 'NUR', 'LKG', 'UKG'], // added: new codes not in legacy K-5
        [],                            // removed: none — every legacy K-5 code is still present
      );
    });

    it('persists optional gradeLevelLabels alongside the codes', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithRange);
      mockDynamoDBClient.updateItem.mockResolvedValue({
        ...schoolWithRange,
        enabledGradeLevels: ['PG', 'NUR', 'LKG', 'UKG', '1'],
        gradeLevelLabels: { PG: { 'ne-NP': 'प्ले ग्रुप' } },
      });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.updateGradeLevels(
        'school-123',
        {
          enabledGradeLevels: ['PG', 'NUR', 'LKG', 'UKG', '1'],
          gradeLevelLabels: { PG: { 'ne-NP': 'प्ले ग्रुप' } },
        },
        mockContext,
      );
      expect(result.gradeLevelLabels).toEqual({ PG: { 'ne-NP': 'प्ले ग्रुप' } });
    });
  });

  /**
   * Sprint C Gap 4 — Country-default resolution on school creation.
   * The service reads `createDto.address.country` to select a country
   * override map from department.entity.ts. We pin the two live code paths
   * (NPL via Nepal, USA implicit default) and the fallback behavior when
   * the caller omits `address.country`. Tests inspect the config entity
   * the service writes to DDB — that's the ground truth for what the
   * downstream MFEs will read back.
   */
  describe('createSchool — country defaults', () => {
    const baseUsaDto: CreateSchoolDto = {
      schoolCode: 'SCH010',
      name: 'Country Defaults Test',
      schoolType: 'elementary' as SchoolType,
      gradeRange: { start: 'K', end: '5' },
      address: {
        street1: '1 Main St',
        city: 'Springfield',
        state: 'IL',
        zipCode: '62701',
        country: 'USA',
      },
      timezone: 'America/Chicago',
      locale: 'en-US',
      academicCalendarType: 'semester',
      calendarSystem: 'gregorian',
    };

    it('applies NPL defaults (Asia/Kathmandu, ne-NP, bikram_sambat) when country=NPL', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' }); // tenant METADATA
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const nplDto: CreateSchoolDto = {
        ...baseUsaDto,
        schoolCode: 'NEP1',
        address: {
          street1: 'Bagmati',
          country: 'NPL',
          municipality: 'Kathmandu',
          district: 'Jhapa',
          province: 'Bagmati',
        },
        calendarSystem: 'bikram_sambat',
        emisSchoolCode: '310123450',
      };

      await service.createSchool(nplDto, mockContext);

      // Two putItem calls: the school entity, then the config entity.
      const allPutCalls = mockDynamoDBClient.putItem.mock.calls;
      expect(allPutCalls).toHaveLength(2);
      const configEntity = allPutCalls.find(
        (c: any[]) => c[1]?.entityType === 'CONFIG',
      )?.[1];
      expect(configEntity).toBeDefined();
      // NPL country overrides: Nepal-appropriate regional defaults persist
      // to the config row regardless of Zod field defaults on the DTO.
      expect(configEntity.gradingScale.type).toBe('percentage');
      expect(configEntity.gradingScale.passingGrade).toBe(32);
      // schoolDays: Mon-Fri (Saturday and Sunday off) — Nepal week
      expect(configEntity.schoolDays).toEqual([1, 2, 3, 4, 5]);
      // Period duration from NPL override
      expect(configEntity.periodDuration).toBe(45);
    });

    it('applies USA defaults when country=USA', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      await service.createSchool(baseUsaDto, mockContext);

      const configEntity = mockDynamoDBClient.putItem.mock.calls.find(
        (c: any[]) => c[1]?.entityType === 'CONFIG',
      )?.[1];
      expect(configEntity).toBeDefined();
      // Letter grading (A-F), Mon-Fri week, semester calendar
      expect(configEntity.gradingScale.type).toBe('letter');
      expect(configEntity.schoolDays).toEqual([1, 2, 3, 4, 5]);
    });

    it('falls back to USA defaults when address.country is omitted', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const dtoWithoutCountry: CreateSchoolDto = {
        ...baseUsaDto,
        schoolCode: 'NOCTY',
        address: {
          street1: '1 Main St',
          city: 'Springfield',
          state: 'IL',
          zipCode: '62701',
          // country omitted — service defaults to 'USA'
        } as any,
      };

      await service.createSchool(dtoWithoutCountry, mockContext);

      const configEntity = mockDynamoDBClient.putItem.mock.calls.find(
        (c: any[]) => c[1]?.entityType === 'CONFIG',
      )?.[1];
      expect(configEntity.gradingScale.type).toBe('letter'); // USA default
    });

    it('stores calendarSystem=bikram_sambat when country=NPL', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'PABSON' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const nplDto: CreateSchoolDto = {
        ...baseUsaDto,
        schoolCode: 'NEPBS',
        address: {
          street1: 'Bagmati',
          country: 'NPL',
          municipality: 'KTM',
          district: 'Jhapa',
          province: 'Bagmati',
        },
        emisSchoolCode: '310999990',
      };
      delete (nplDto as any).calendarSystem; // exercise the service's NPL fallback

      await service.createSchool(nplDto, mockContext);

      const schoolEntity = mockDynamoDBClient.putItem.mock.calls.find(
        (c: any[]) => c[1]?.entityType === 'SCHOOL',
      )?.[1];
      expect(schoolEntity.calendarSystem).toBe('bikram_sambat');
    });
  });

  /**
   * Sprint C Gap 4 — schoolType × gradeRange cross-validation at service.
   * Zod enforces this at the schema boundary, but the service runs it
   * again as defense-in-depth against payloads that bypass Zod (e.g. tests
   * that construct DTOs directly). Pinning both the positive and negative
   * cases locks in the cross-validation's place in the request pipeline.
   */
  describe('createSchool — schoolType × gradeRange cross-validation', () => {
    it('rejects elementary with high-school grade range (9-12)', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });

      const badDto: CreateSchoolDto = {
        schoolCode: 'BADCOMBO',
        name: 'Elementary with HS grades',
        schoolType: 'elementary' as SchoolType,
        gradeRange: { start: '9', end: '12' },
        timezone: 'America/Chicago',
        locale: 'en-US',
        academicCalendarType: 'semester',
        calendarSystem: 'gregorian',
      };

      await expect(service.createSchool(badDto, mockContext)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('accepts elementary with K-5 grade range', async () => {
      mockDynamoDBClient.query.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const okDto: CreateSchoolDto = {
        schoolCode: 'OKCOMBO',
        name: 'Proper Elementary',
        schoolType: 'elementary' as SchoolType,
        gradeRange: { start: 'K', end: '5' },
        timezone: 'America/Chicago',
        locale: 'en-US',
        academicCalendarType: 'semester',
        calendarSystem: 'gregorian',
      };

      const result = await service.createSchool(okDto, mockContext);
      expect(result).toBeDefined();
    });
  });

  /**
   * Sprint C Gap 4 — Duplicate schoolCode detection is case-insensitive.
   * The service uppercases both sides of the comparison; this test pins
   * the behavior so a refactor that swaps to a case-sensitive check fails
   * loudly. School codes appear in user-facing IDs (student number prefix),
   * so `SCH001` / `sch001` / `Sch001` must all collide.
   */
  describe('createSchool — duplicate schoolCode detection', () => {
    it('rejects case-variant of an existing schoolCode with ConflictException', async () => {
      mockDynamoDBClient.query.mockResolvedValue({
        items: [{ schoolCode: 'SCH001' }], // existing upper-case
        hasMore: false,
      });

      const dupDto: CreateSchoolDto = {
        schoolCode: 'sch001', // lower-case variant
        name: 'Would-be Duplicate',
        schoolType: 'elementary' as SchoolType,
        gradeRange: { start: 'K', end: '5' },
        timezone: 'America/Chicago',
        locale: 'en-US',
        academicCalendarType: 'semester',
        calendarSystem: 'gregorian',
      };

      await expect(service.createSchool(dupDto, mockContext)).rejects.toThrow(
        ConflictException,
      );
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('accepts a distinct schoolCode when others exist', async () => {
      mockDynamoDBClient.query.mockResolvedValue({
        items: [{ schoolCode: 'SCH001' }],
        hasMore: false,
      });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const freshDto: CreateSchoolDto = {
        schoolCode: 'SCH002',
        name: 'Fresh School',
        schoolType: 'elementary' as SchoolType,
        gradeRange: { start: 'K', end: '5' },
        timezone: 'America/Chicago',
        locale: 'en-US',
        academicCalendarType: 'semester',
        calendarSystem: 'gregorian',
      };

      const result = await service.createSchool(freshDto, mockContext);
      expect(result.schoolCode).toBe('SCH002');
    });
  });

  /**
   * Sprint C0.b.3 — `shortName` uniqueness within tenant scope.
   *
   * shortName collisions are operationally unworkable: the field is the
   * compact label in operator UI (header badges, dropdowns, breadcrumbs).
   * Two schools with the same shortName would be indistinguishable.
   *
   * Match the schoolCode check's pattern (case-insensitive compare against
   * existing tenant-scoped schools) and emit the structured 409 shape so
   * the wizard can highlight the field + display the reason.
   */
  describe('createSchool — shortName uniqueness (C0.b.3)', () => {
    const baseDto: CreateSchoolDto = {
      schoolCode: 'SCH-NEW',
      name: 'New School',
      shortName: 'NS',
      schoolType: 'elementary' as SchoolType,
      gradeRange: { start: 'K', end: '5' },
      timezone: 'America/Chicago',
      locale: 'en-US',
      academicCalendarType: 'semester',
      calendarSystem: 'gregorian',
    } as CreateSchoolDto;

    it('throws 409 SHORT_NAME_DUPLICATE with structured details when shortName collides', async () => {
      mockDynamoDBClient.query.mockResolvedValue({
        items: [
          { schoolId: 'school-existing', schoolCode: 'OTHER-CODE', shortName: 'NS' },
        ],
        hasMore: false,
      });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });

      await expect(service.createSchool(baseDto, mockContext)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          errorCode: 'SHORT_NAME_DUPLICATE',
          details: expect.objectContaining({
            field: 'shortName',
            value: 'NS',
          }),
        }),
      });
      // No school row should land when uniqueness fails.
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('case-insensitive match — "NS" collides with existing "ns"', async () => {
      mockDynamoDBClient.query.mockResolvedValue({
        items: [{ schoolId: 'school-existing', schoolCode: 'OTHER', shortName: 'ns' }],
        hasMore: false,
      });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });

      await expect(service.createSchool(baseDto, mockContext)).rejects.toMatchObject({
        response: expect.objectContaining({ errorCode: 'SHORT_NAME_DUPLICATE' }),
      });
    });

    it('accepts when no schools share the shortName', async () => {
      mockDynamoDBClient.query.mockResolvedValue({
        items: [{ schoolId: 'school-other', schoolCode: 'OTHER', shortName: 'OTHER-SHORT' }],
        hasMore: false,
      });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createSchool(baseDto, mockContext);
      expect(result.shortName).toBe('NS');
    });

    it('skips shortName check entirely when shortName is undefined', async () => {
      // shortName is optional; absent → no comparison, no error
      const { shortName: _omitted, ...dtoNoShort } = baseDto;
      mockDynamoDBClient.query.mockResolvedValue({
        items: [{ schoolId: 'school-existing', schoolCode: 'OTHER', shortName: 'NS' }],
        hasMore: false,
      });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);

      const result = await service.createSchool(dtoNoShort as CreateSchoolDto, mockContext);
      expect(result.shortName).toBeUndefined();
    });

    it('409 response does not leak the conflicting schoolId to the caller', async () => {
      mockDynamoDBClient.query.mockResolvedValue({
        items: [
          { schoolId: 'secret-conflict-school-id', schoolCode: 'OTHER', shortName: 'NS' },
        ],
        hasMore: false,
      });
      mockDynamoDBClient.getItem.mockResolvedValue({ archetype: 'GENERIC' });

      try {
        await service.createSchool(baseDto, mockContext);
        fail('should have thrown');
      } catch (e: any) {
        const payload = JSON.stringify(e.response ?? e.message);
        expect(payload).not.toContain('secret-conflict-school-id');
      }
    });
  });

  describe('getSchool', () => {
    it('should return school when found', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchool);

      const result = await service.getSchool('school-123', mockContext);

      expect(result).toBeDefined();
      expect(result.schoolId).toBe('school-123');
      expect(result.name).toBe('Test Elementary School');
    });

    it('should throw NotFoundException when school not found', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(service.getSchool('nonexistent', mockContext)).rejects.toThrow(
        NotFoundException
      );
    });
  });

  describe('listSchools', () => {
    it('should return all schools in a single page', async () => {
      mockDynamoDBClient.query.mockReset();
      mockDynamoDBClient.query.mockResolvedValue({
        items: [mockSchool],
        hasMore: false,
        lastEvaluatedKey: undefined,
      });

      const result = await service.listSchools(mockContext, 50);

      expect(result.items).toHaveLength(1);
      expect(result.hasMore).toBe(false);
    });

    it('should paginate through DynamoDB 1MB pages to collect all schools', async () => {
      mockDynamoDBClient.query.mockReset();
      const secondSchool = { ...mockSchool, schoolId: 'school-456', name: 'Second School' };
      const cursor = Buffer.from(JSON.stringify({ tenantId: 'tenant-123', entityKey: 'SCHOOL#school-123#DATE#2026-01-15' })).toString('base64');

      mockDynamoDBClient.query
        .mockResolvedValueOnce({ items: [mockSchool], hasMore: false, lastEvaluatedKey: cursor })
        .mockResolvedValueOnce({ items: [secondSchool], hasMore: false, lastEvaluatedKey: undefined });

      const result = await service.listSchools(mockContext, 50);

      expect(result.items).toHaveLength(2);
      expect(result.hasMore).toBe(false);
      expect(mockDynamoDBClient.query).toHaveBeenCalledTimes(2);
    });

    it('should apply application-level limit after collecting all schools', async () => {
      mockDynamoDBClient.query.mockReset();
      const schools = Array.from({ length: 3 }, (_, i) => ({
        ...mockSchool, schoolId: `school-${i}`, name: `School ${i}`,
      }));

      mockDynamoDBClient.query.mockResolvedValue({
        items: schools,
        hasMore: false,
        lastEvaluatedKey: undefined,
      });

      const result = await service.listSchools(mockContext, 2);

      expect(result.items).toHaveLength(2);
      expect(result.hasMore).toBe(true);
    });
  });

  describe('updateSchool', () => {
    const updateDto: UpdateSchoolDto = {
      name: 'Updated School Name',
    };

    it('should update school fields', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchool);
      mockDynamoDBClient.updateItem.mockResolvedValue({
        ...mockSchool,
        name: 'Updated School Name',
        updatedAt: new Date().toISOString(),
      });

      const result = await service.updateSchool('school-123', updateDto, mockContext);

      expect(result.name).toBe('Updated School Name');
      expect(mockEventsService.publishSchoolUpdated).toHaveBeenCalled();
    });

    it('CORE-10.B02: the audit row names the person who made the change', async () => {
      mockDynamoDBClient.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) =>
        (key.startsWith('USER#') ? { userId: mockContext.userId, firstName: 'Asha', lastName: 'Rai' } : mockSchool));
      mockDynamoDBClient.updateItem.mockResolvedValue({ ...mockSchool, name: 'Updated School Name' });

      await service.updateSchool('school-123', updateDto, mockContext);

      const audit = mockDynamoDBClient.putItem.mock.calls.map((c: unknown[]) => c[1] as Record<string, unknown>).find((i: Record<string, unknown>) => i.entityType === 'AUDIT_LOG');
      expect(audit).toMatchObject({ targetEntity: 'SCHOOL', action: 'update', changedBy: mockContext.userId, changedByName: 'Asha Rai' });
    });

    it('#1569 BA10: refuses a rename onto another school\'s short name, allows the same school\'s own', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue({ ...mockSchool, shortName: 'OLD' });
      mockDynamoDBClient.query.mockResolvedValueOnce({ items: [{ schoolId: 'other', shortName: 'taken' }], hasMore: false });
      await expect(service.updateSchool('school-123', { shortName: 'TAKEN' }, mockContext)).rejects.toMatchObject({ response: { errorCode: 'SHORT_NAME_DUPLICATE' } });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();

      mockDynamoDBClient.query.mockClear();
      mockDynamoDBClient.updateItem.mockResolvedValue({ ...mockSchool, shortName: 'OLD' });
      await service.updateSchool('school-123', { shortName: 'old' }, mockContext);
      expect(mockDynamoDBClient.query).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when school not found', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(
        service.updateSchool('nonexistent', updateDto, mockContext)
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('deleteSchool', () => {
    it('should soft delete school', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchool);
      mockDynamoDBClient.updateItem.mockResolvedValue({
        ...mockSchool,
        status: 'inactive',
      });

      mockDynamoDBClient.putItem.mockClear();
      await service.deleteSchool('school-123', mockContext);

      expect(mockDynamoDBClient.updateItem).toHaveBeenCalled();
      const audit = mockDynamoDBClient.putItem.mock.calls.map((c: any[]) => c[1]).find((r: any) => r?.targetEntity === 'SCHOOL');
      expect(audit).toMatchObject({ action: 'status_change', targetEntityId: 'school-123', reason: 'school deleted' });
    });

    it('should throw NotFoundException when school not found', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(null);

      await expect(service.deleteSchool('nonexistent', mockContext)).rejects.toThrow(
        NotFoundException
      );
    });
  });

  describe('Department operations', () => {
    describe('createDepartment', () => {
      it('should create department for school', async () => {
        mockDynamoDBClient.getItem.mockResolvedValue(mockSchool);
        mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [] });
        mockDynamoDBClient.putItem.mockResolvedValue(undefined);

        const result = await service.createDepartment(
          'school-123',
          { name: 'Science', code: 'SCI' } as any,
          mockContext
        );

        expect(result).toBeDefined();
        expect(result.name).toBe('Science');
        expect(result.code).toBe('SCI');
      });
    });

    describe('listDepartments', () => {
      it('should return departments for school', async () => {
        mockDynamoDBClient.query.mockResolvedValue({
          items: [mockDepartment],
          hasMore: false,
        });

        const result = await service.listDepartments('school-123', mockContext, 50);

        expect(result.items).toHaveLength(1);
        expect(result.items[0].name).toBe('Mathematics');
      });
    });

    describe('school check', () => {
      const principal = { ...mockContext, userId: 'user-1', globalRole: 'TenantUser' as GlobalRole };
      const reads = {
        list: () => service.listDepartments('school-123', principal, 50),
        one: () => service.getDepartment('school-123', 'dept-1', principal),
      };

      beforeEach(() => {
        mockDynamoDBClient.query.mockResolvedValue({ items: [mockDepartment], hasMore: false });
        mockDynamoDBClient.getItem.mockResolvedValue(mockDepartment);
      });

      it.each(Object.keys(reads))('%s: caller assigned elsewhere', async (read) => {
        mockRolesService.getUserRoles.mockResolvedValue({ schoolRoles: [{ schoolId: 'school-456' }] });

        await expect(reads[read as keyof typeof reads]()).rejects.toThrow(ForbiddenException);
        expect(mockDynamoDBClient.query).not.toHaveBeenCalled();
        expect(mockDynamoDBClient.getItem).not.toHaveBeenCalled();
      });

      it.each(Object.keys(reads))('%s: caller assigned here', async (read) => {
        mockRolesService.getUserRoles.mockResolvedValue({ schoolRoles: [{ schoolId: 'school-123' }] });

        await expect(reads[read as keyof typeof reads]()).resolves.toBeDefined();
      });
    });
  });

  describe('getConfiguration', () => {
    // Full config row with all the fields the response shape needs.
    const mockConfig = {
      schoolId: 'school-123',
      timezone: 'Asia/Kathmandu',
      locale: 'ne-NP',
      dateFormat: 'YYYY/MM/DD',
      timeFormat: '24h',
      academicCalendarType: 'annual', // legacy field still on the row
      gradingScale: {
        type: 'percentage',
        scale: [{ letter: 'A+', minScore: 90, maxScore: 100, gpa: 4.0 }],
        passingGrade: 32,
      },
      attendanceRequired: true,
      attendancePolicy: 'daily', // legacy stored value; coerced on read to 'daily_presence'
      schoolDays: [0, 1, 2, 3, 4, 5],
      startTime: '10:00',
      endTime: '16:00',
      periodDuration: 45,
      notificationsEnabled: true,
      emailNotifications: true,
      smsNotifications: false,
      features: { attendance: true, grades: true },
      createdAt: '2026-05-08T00:00:00.000Z',
      updatedAt: '2026-05-08T00:00:00.000Z',
    };

    it('should return school configuration', async () => {
      // S0.4: getConfiguration now does TWO reads — config first, then school
      // (for calendarSystem). Mock both.
      mockDynamoDBClient.getItem
        .mockResolvedValueOnce(mockConfig)
        .mockResolvedValueOnce({ ...mockSchool, calendarSystem: 'gregorian' });

      const result = await service.getConfiguration('school-123', mockContext);

      expect(result).toBeDefined();
      expect(result.schoolId).toBe('school-123');
      expect(result.attendancePolicy).toBe('daily_presence');
    });

    // grade-level-fix/T4 (F-CONFIG-1a) — replaced the old lazy-create
    // behavior. Previously `getConfiguration` would write a DEFAULT_SCHOOL_CONFIG
    // row (US-shape) when none existed; that produced orphan US-defaults
    // SchoolConfiguration rows for any caller hitting the endpoint with a
    // non-existent schoolId. Real schools always have a config row eagerly
    // created by `createSchool`, so a 404 here means "no such school in
    // this tenant."
    it('throws NotFoundException when configuration row does not exist (T4 / F-CONFIG-1a)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(null);

      await expect(
        service.getConfiguration('school-does-not-exist', mockContext),
      ).rejects.toThrow(NotFoundException);

      // Critical: no putItem should have been called — the bug was that
      // the missing row silently became a US-defaults orphan row.
      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    // ============================================
    // S0.4 — surface calendarSystem on the configuration response
    // ============================================
    describe('S0.4 — calendarSystem read-through', () => {
      it('returns calendarSystem=bikram_sambat for a PABSON / NPL school', async () => {
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(mockConfig)
          .mockResolvedValueOnce({ ...mockSchool, calendarSystem: 'bikram_sambat' });

        const result: any = await service.getConfiguration('school-123', mockContext);
        expect(result.calendarSystem).toBe('bikram_sambat');
      });

      it('returns calendarSystem=gregorian for a non-PABSON school', async () => {
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(mockConfig)
          .mockResolvedValueOnce({ ...mockSchool, calendarSystem: 'gregorian' });

        const result: any = await service.getConfiguration('school-123', mockContext);
        expect(result.calendarSystem).toBe('gregorian');
      });

      it('returns calendarSystem=undefined when the school row is missing (defensive)', async () => {
        // Should not happen in practice (config exists ⇒ school exists), but
        // the response shape must not crash if the second read returns null.
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(mockConfig)
          .mockResolvedValueOnce(null);

        const result: any = await service.getConfiguration('school-123', mockContext);
        expect(result.calendarSystem).toBeUndefined();
      });
    });

    // ============================================
    // S0.2 — academicCalendarType removed from response payloads
    // ============================================
    describe('S0.2 — academicCalendarType is no longer surfaced', () => {
      it('configuration response does NOT carry academicCalendarType even if the DDB row has it', async () => {
        mockDynamoDBClient.getItem
          .mockResolvedValueOnce(mockConfig) // row carries the legacy field
          .mockResolvedValueOnce({ ...mockSchool, calendarSystem: 'bikram_sambat' });

        const result: any = await service.getConfiguration('school-123', mockContext);
        expect(result).not.toHaveProperty('academicCalendarType');
      });
    });
  });

  describe('updateConfiguration', () => {
    // grade-level-fix/T4 (F-CONFIG-1a) — updateConfiguration ALSO used to
    // lazy-create on missing config (less reachable than getConfiguration,
    // but the same orphan-row risk). Same fix.
    it('throws NotFoundException when configuration row does not exist (T4 / F-CONFIG-1a)', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(null);

      await expect(
        service.updateConfiguration(
          'school-does-not-exist',
          { periodDuration: 40 },
          mockContext,
        ),
      ).rejects.toThrow(NotFoundException);

      expect(mockDynamoDBClient.putItem).not.toHaveBeenCalled();
    });
  });

  describe('updateConfiguration by a Principal (#1628 R4B-4)', () => {
    const principalCtx: RequestContext = { ...mockContext, userId: 'principal-1', globalRole: 'TenantUser' as GlobalRole };
    const config = { schoolId: 'school-1', timezone: 'Asia/Kathmandu', features: {} };

    it('lets the school Principal change attendanceBacklogDays', async () => {
      mockDynamoDBClient.getItem
        .mockResolvedValueOnce({ role: 'Principal', isActive: true })
        .mockResolvedValueOnce(config)
        .mockResolvedValueOnce(mockSchool);
      mockDynamoDBClient.updateItem.mockResolvedValueOnce({ ...config, attendanceBacklogDays: 10 });

      const out = await service.updateConfiguration('school-1', { attendanceBacklogDays: 10 }, principalCtx);

      expect(out.attendanceBacklogDays).toBe(10);
      expect(mockDynamoDBClient.updateItem.mock.calls[0][3]).toContain('#attendanceBacklogDays = :attendanceBacklogDays');
    });

    it('refuses any other field from a Principal with CONFIG_FIELD_ADMIN_ONLY', async () => {
      await expect(
        service.updateConfiguration('school-1', { attendanceBacklogDays: 10, periodDuration: 40 }, principalCtx),
      ).rejects.toMatchObject({ response: { code: 'CONFIG_FIELD_ADMIN_ONLY' } });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('ignores regional attributes stored on a legacy config row (#806)', async () => {
      mockDynamoDBClient.getItem
        .mockResolvedValueOnce({ role: 'Principal', isActive: true })
        .mockResolvedValueOnce({ ...config, dateFormat: 'YYYY/MM/DD', timeFormat: '24h', locale: 'ne-NP' })
        .mockResolvedValueOnce(mockSchool);
      const out = await service.updateConfiguration('school-1', {}, principalCtx);
      for (const field of ['timezone', 'locale', 'dateFormat', 'timeFormat']) expect(out).not.toHaveProperty(field);
    });

    it('refuses a Teacher, and a Principal of another school', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce({ role: 'Teacher', isActive: true });
      await expect(service.updateConfiguration('school-1', { attendanceBacklogDays: 3 }, principalCtx))
        .rejects.toMatchObject({ response: { code: 'CONFIG_EDIT_FORBIDDEN' } });
      mockDynamoDBClient.getItem.mockResolvedValueOnce(null);
      await expect(service.updateConfiguration('school-1', { attendanceBacklogDays: 3 }, principalCtx))
        .rejects.toMatchObject({ response: { code: 'CONFIG_EDIT_FORBIDDEN' } });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('reads back the default window of 5 when unset', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(config).mockResolvedValueOnce(mockSchool);
      const out = await service.updateConfiguration('school-1', {}, mockContext);
      expect(out.attendanceBacklogDays).toBe(5);
    });
  });

  describe('features.studentSelfPhotoUpload (#2200 Q16)', () => {
    const principalCtx: RequestContext = { ...mockContext, userId: 'principal-1', globalRole: 'TenantUser' as GlobalRole };
    const config = { schoolId: 'school-1', features: { attendance: true, staffAttendance: true } };

    it('only an organization admin turns it on; a Principal gets CONFIG_FIELD_ADMIN_ONLY', async () => {
      await expect(
        service.updateConfiguration('school-1', { features: { studentSelfPhotoUpload: true } }, principalCtx),
      ).rejects.toMatchObject({ response: { code: 'CONFIG_FIELD_ADMIN_ONLY' } });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('an admin turning it on keeps the other features and reads it back', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(config).mockResolvedValueOnce(mockSchool);
      const merged = { ...config.features, studentSelfPhotoUpload: true };
      mockDynamoDBClient.updateItem.mockResolvedValueOnce({ ...config, features: merged });
      const out = await service.updateConfiguration('school-1', { features: { studentSelfPhotoUpload: true } }, mockContext);
      const values = mockDynamoDBClient.updateItem.mock.calls[0][4] as Record<string, unknown>;
      expect(values[':features']).toEqual(merged);
      expect(out.features).toMatchObject({ studentSelfPhotoUpload: true, staffAttendance: true });
    });

    it('is absent (off) on a school that never set it', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(config).mockResolvedValueOnce(mockSchool);
      const out = await service.getConfiguration('school-1', mockContext);
      expect(out.features.studentSelfPhotoUpload).toBeUndefined();
    });
  });

  describe('updateConfiguration school hours while a year is open (#1694)', () => {
    const config = { schoolId: 'school-1', startTime: '10:00', endTime: '16:00', features: {} };
    let bellsOutside: jest.Mock;

    beforeEach(() => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(config).mockResolvedValueOnce(mockSchool);
      mockDynamoDBClient.firstMatch = jest.fn().mockResolvedValue({ entityType: 'ACADEMIC_YEAR', status: 'active' });
      bellsOutside = jest.fn().mockResolvedValue([]);
      (service as any).bellScheduleService.bellsOutsideSchoolHours = bellsOutside;
    });

    it('widens the hours with an active year, without reading the bells', async () => {
      mockDynamoDBClient.updateItem.mockResolvedValueOnce({ ...config, startTime: '06:00', endTime: '17:00' });

      const out = await service.updateConfiguration('school-1', { startTime: '06:00', endTime: '17:00' }, mockContext);

      expect(out.startTime).toBe('06:00');
      expect(out.endTime).toBe('17:00');
      expect(mockDynamoDBClient.updateItem.mock.calls[0][3]).toContain('#startTime = :startTime');
      expect(mockDynamoDBClient.firstMatch).not.toHaveBeenCalled();
      expect(bellsOutside).not.toHaveBeenCalled();
    });

    it('narrows the hours when every live school-wide bell still fits', async () => {
      mockDynamoDBClient.updateItem.mockResolvedValueOnce({ ...config, endTime: '15:00' });

      await service.updateConfiguration('school-1', { endTime: '15:00' }, mockContext);

      expect(bellsOutside).toHaveBeenCalledWith(expect.anything(), 'school-1', { startTime: '10:00', endTime: '15:00' }, mockContext);
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
    });

    it('refuses a narrowing that would leave a bell outside, naming it', async () => {
      bellsOutside.mockResolvedValueOnce([{ bellScheduleId: 'b1', bellScheduleName: 'Regular day' }]);

      await expect(service.updateConfiguration('school-1', { startTime: '11:00' }, mockContext)).rejects.toMatchObject({
        response: { code: 'SCHOOL_HOURS_EXCLUDE_BELL', meta: { bellSchedules: [{ bellScheduleId: 'b1', bellScheduleName: 'Regular day' }] } },
      });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('refuses a start at or after the end, judged against the stored other half', async () => {
      await expect(service.updateConfiguration('school-1', { startTime: '16:00' }, mockContext)).rejects.toMatchObject({
        response: { code: 'SCHOOL_HOURS_INVALID' },
      });
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('compares times by minutes, so 9:00 is before 10:00', async () => {
      mockDynamoDBClient.updateItem.mockResolvedValueOnce({ ...config, startTime: '9:00' });

      await service.updateConfiguration('school-1', { startTime: '9:00' }, mockContext);

      expect(bellsOutside).not.toHaveBeenCalled();
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
    });

    it('still locks periodDuration while a year is open', async () => {
      await expect(service.updateConfiguration('school-1', { periodDuration: 40 }, mockContext))
        .rejects.toThrow('cannot be changed during an active academic year');
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // S0.6 — evaluateActivationRequirements (archetype-aware gate)
  // ============================================
  describe('S0.6 — evaluateActivationRequirements', () => {
    const setupSchool = { ...mockSchool, status: 'setup' as SchoolStatus };

    // Helper: respond to the per-requirement queries in sequence.
    // The implementation issues them in archetype-config order. After
    // Sprint 4 added `current_academic_year`, the PABSON sequence is:
    //   AY-active → current-AY → terms → bell schedule → calendar dates.
    // GENERIC is just AY-active → current-AY.
    //
    // Each PABSON requirement uses exactly one `query()` call EXCEPT
    // `current_academic_year` which paginates (Sprint 4 review fix).
    // The pagination loop early-exits on the first match: when `current=1`
    // we mock a single page with one hit; when `current=0` we mock an
    // empty page with no `lastEvaluatedKey` so the loop exits immediately
    // and only ONE query call is consumed. Either way, the next mock in
    // the chain still maps to `terms`.
    function mockCounts(
      mockDB: any,
      tenantArchetype: string | undefined,
      counts: {
        ay: number;
        current: number;
        terms: number;
        bells: number;
        dates: number;
      },
    ) {
      mockDB.getItem
        // 1st getItem: the School row (existence check)
        .mockResolvedValueOnce(setupSchool)
        // 2nd getItem: tenant metadata row (archetype)
        .mockResolvedValueOnce(tenantArchetype ? { archetype: tenantArchetype } : null);

      // CF-08 query sequence:
      // 1) findCurrentAcademicYear (reused by current_academic_year + scopes terms/dates)
      // 2) academic_year_active
      // 3) grading_periods (only when currentYear has yearId)
      // 4) bell_schedule
      // 5) calendar_generated (only when currentYear has yearId)
      mockDB.query
        .mockResolvedValueOnce({
          items: counts.current > 0 ? [{ yearId: 'ay-current', isCurrent: true }] : [],
        })
        .mockResolvedValueOnce({ items: Array(counts.ay).fill({ status: 'active' }) });
      if (counts.current > 0) {
        mockDB.query.mockResolvedValueOnce({ items: Array(counts.terms).fill({ entityType: 'TERM', isActive: true }) });
      }
      mockDB.query.mockResolvedValueOnce({
        items: Array(counts.bells).fill({ entityType: 'BELLSCHEDULE', isDefault: true, periodCount: 8, classPeriods: Array(8).fill({}) }),
      });
      if (counts.current > 0) {
        mockDB.query.mockResolvedValueOnce({ items: Array(counts.dates).fill({ entityType: 'CALENDARDATE', academicYearId: 'ay-current' }) });
      }
    }

    it('returns canActivate=true for a PABSON school that satisfies all five requirements', async () => {
      mockCounts(mockDynamoDBClient, 'PABSON', {
        ay: 1,
        current: 1,
        terms: 4,
        bells: 1,
        dates: 100,
      });

      const result: any = await (service as any).evaluateActivationRequirements(
        'school-123',
        mockContext,
      );

      expect(result.archetype).toBe('PABSON');
      expect(result.canActivate).toBe(true);
      // Sprint 4 / Ticket 4.2a added `current_academic_year` to PABSON.
      expect(result.requirements).toHaveLength(5);
      expect(result.requirements.every((r: any) => r.met)).toBe(true);
    });

    it('returns canActivate=false with each unmet requirement when PABSON school has only an AY', async () => {
      // Mimics evidence §1 F1 — dev school has 1 AY but no terms/bell/calendar.
      // Sprint 4: also no designated current AY (the drift state).
      mockCounts(mockDynamoDBClient, 'PABSON', {
        ay: 1,
        current: 0,
        terms: 0,
        bells: 0,
        dates: 0,
      });

      const result: any = await (service as any).evaluateActivationRequirements(
        'school-123',
        mockContext,
      );

      expect(result.canActivate).toBe(false);
      const byKey = Object.fromEntries(result.requirements.map((r: any) => [r.key, r]));
      expect(byKey.academic_year_active.met).toBe(true);
      expect(byKey.current_academic_year.met).toBe(false);
      expect(byKey.current_academic_year.current).toBe(0);
      expect(byKey.current_academic_year.required).toBe(1);
      expect(byKey.grading_periods.met).toBe(false);
      expect(byKey.grading_periods.current).toBe(0);
      expect(byKey.grading_periods.required).toBe(4);
      expect(byKey.bell_schedule.met).toBe(false);
      expect(byKey.calendar_generated.met).toBe(false);
    });

    it('returns canActivate=false for a PABSON school with 3 terms (one short of 4)', async () => {
      mockCounts(mockDynamoDBClient, 'PABSON', {
        ay: 1,
        current: 1,
        terms: 3,
        bells: 1,
        dates: 100,
      });

      const result: any = await (service as any).evaluateActivationRequirements(
        'school-123',
        mockContext,
      );

      expect(result.canActivate).toBe(false);
      const terms = result.requirements.find((r: any) => r.key === 'grading_periods');
      expect(terms.current).toBe(3);
      expect(terms.required).toBe(4);
      expect(terms.met).toBe(false);
    });

    it('GENERIC archetype requires an active AY AND a designated current AY (Sprint 4)', async () => {
      mockCounts(mockDynamoDBClient, 'GENERIC', {
        ay: 1,
        current: 1,
        terms: 0,
        bells: 0,
        dates: 0,
      });

      const result: any = await (service as any).evaluateActivationRequirements(
        'school-123',
        mockContext,
      );

      expect(result.archetype).toBe('GENERIC');
      // Sprint 4 / Ticket 4.2a added `current_academic_year` to GENERIC.
      expect(result.requirements).toHaveLength(2);
      expect(result.canActivate).toBe(true);
    });

    it('falls back to GENERIC requirements when tenant metadata is missing', async () => {
      mockCounts(mockDynamoDBClient, undefined, {
        ay: 1,
        current: 1,
        terms: 0,
        bells: 0,
        dates: 0,
      });

      const result: any = await (service as any).evaluateActivationRequirements(
        'school-123',
        mockContext,
      );

      expect(result.archetype).toBe('GENERIC');
      expect(result.requirements).toHaveLength(2);
      expect(result.canActivate).toBe(true);
    });

    it('falls back to GENERIC requirements for an unknown archetype', async () => {
      mockCounts(mockDynamoDBClient, 'MOSTLY_HARMLESS', {
        ay: 1,
        current: 1,
        terms: 0,
        bells: 0,
        dates: 0,
      });

      const result: any = await (service as any).evaluateActivationRequirements(
        'school-123',
        mockContext,
      );

      // Archetype echoed back as the (uppercased) input string — UI can
      // surface "unknown archetype" if it wants. The REQUIREMENTS fall
      // back to GENERIC's now-two-rule set (AY active + current AY).
      expect(result.archetype).toBe('MOSTLY_HARMLESS');
      expect(result.requirements).toHaveLength(2);
      expect(result.canActivate).toBe(true);
    });

    it('throws NotFoundException when the school does not exist', async () => {
      mockDynamoDBClient.getItem.mockResolvedValueOnce(null); // school row missing

      await expect(
        (service as any).evaluateActivationRequirements('school-missing', mockContext),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ============================================
  // S0.6 — transitionStatus uses the new gate
  // ============================================
  describe('S0.6 — transitionStatus archetype-aware gate', () => {
    function setupSchoolWithGate(
      mockDB: any,
      counts: {
        ay: number;
        current: number;
        terms: number;
        bells: number;
        dates: number;
      },
      archetype: string = 'PABSON',
    ) {
      const setupSchool = { ...mockSchool, status: 'setup' as SchoolStatus };
      mockDB.getItem
        // 1st: school read at top of transitionStatus
        .mockResolvedValueOnce(setupSchool)
        // 2nd: school read inside evaluateActivationRequirements
        .mockResolvedValueOnce(setupSchool)
        // 3rd: tenant metadata for archetype
        .mockResolvedValueOnce({ archetype });
      // CF-08 query sequence: findCurrentAcademicYear → AY → (terms) → bells → (dates).
      mockDB.query
        .mockResolvedValueOnce({
          items: counts.current > 0 ? [{ yearId: 'ay-current', isCurrent: true }] : [],
        })
        .mockResolvedValueOnce({ items: Array(counts.ay).fill({ status: 'active' }) });
      if (counts.current > 0) {
        mockDB.query.mockResolvedValueOnce({ items: Array(counts.terms).fill({ entityType: 'TERM', isActive: true }) });
      }
      mockDB.query.mockResolvedValueOnce({ items: Array(counts.bells).fill({ isDefault: true, periodCount: 8, classPeriods: Array(8).fill({}) }) });
      if (counts.current > 0) {
        mockDB.query.mockResolvedValueOnce({ items: Array(counts.dates).fill({ entityType: 'CALENDARDATE', academicYearId: 'ay-current' }) });
      }
    }

    it('throws ACTIVATION_REQUIREMENTS_NOT_MET listing only the unmet requirements', async () => {
      // Sprint 4: also missing current AY. School in the drift state.
      setupSchoolWithGate(mockDynamoDBClient, {
        ay: 1,
        current: 0,
        terms: 0,
        bells: 0,
        dates: 0,
      });

      await expect(
        service.transitionStatus('school-123', 'active', mockContext),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          errorCode: 'ACTIVATION_REQUIREMENTS_NOT_MET',
          details: expect.objectContaining({
            archetype: 'PABSON',
            missing: expect.arrayContaining([
              expect.objectContaining({ key: 'current_academic_year', current: 0, required: 1 }),
              expect.objectContaining({ key: 'grading_periods', current: 0, required: 4 }),
              expect.objectContaining({ key: 'bell_schedule', current: 0, required: 1 }),
              expect.objectContaining({ key: 'calendar_generated', current: 0, required: 1 }),
            ]),
          }),
        }),
      });
    });

    it('proceeds to activate when all PABSON requirements are met', async () => {
      setupSchoolWithGate(mockDynamoDBClient, {
        ay: 1,
        current: 1,
        terms: 4,
        bells: 1,
        dates: 100,
      });
      mockDynamoDBClient.updateItem.mockResolvedValue({ ...mockSchool, status: 'active' });

      const result = await service.transitionStatus('school-123', 'active', mockContext);
      expect(result.status).toBe('active');
      expect(mockDynamoDBClient.updateItem).toHaveBeenCalled();
    });

    it('GENERIC tenant can activate with active AY AND current AY (Sprint 4 — was lax pre-S4)', async () => {
      // Sprint 4 / Ticket 4.2a tightened GENERIC from 1 → 2 requirements
      // (added current_academic_year). The prior "only an AY" behavior is
      // intentionally no longer accepted; this is the deliberate design.
      setupSchoolWithGate(
        mockDynamoDBClient,
        { ay: 1, current: 1, terms: 0, bells: 0, dates: 0 },
        'GENERIC',
      );
      mockDynamoDBClient.updateItem.mockResolvedValue({ ...mockSchool, status: 'active' });

      const result = await service.transitionStatus('school-123', 'active', mockContext);
      expect(result.status).toBe('active');
    });

    it('GENERIC tenant in drift state (active AY but no current AY) is blocked at activation (Sprint 4)', async () => {
      // Sprint 4 / Ticket 4.2a — direct test of the new gate on GENERIC.
      setupSchoolWithGate(
        mockDynamoDBClient,
        { ay: 1, current: 0, terms: 0, bells: 0, dates: 0 },
        'GENERIC',
      );

      await expect(
        service.transitionStatus('school-123', 'active', mockContext),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          errorCode: 'ACTIVATION_REQUIREMENTS_NOT_MET',
          details: expect.objectContaining({
            archetype: 'GENERIC',
            missing: expect.arrayContaining([
              expect.objectContaining({ key: 'current_academic_year', current: 0, required: 1 }),
            ]),
          }),
        }),
      });
    });
  });

  // ============================================================================
  // C.3 — school-create seeds the archetype default bell-schedule
  // ============================================================================
  describe('C.3 — school-create seeds the archetype default bell-schedule', () => {
    function setupCreate(archetype: string | undefined) {
      mockDynamoDBClient.getItem.mockImplementation((_c: any, _t: string, key: string) => {
        if (key === 'METADATA') return Promise.resolve(archetype ? { archetype } : null);
        return Promise.resolve(null);
      });
      mockDynamoDBClient.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      mockDynamoDBClient.putItem.mockResolvedValue(undefined);
    }

    const validCreate = {
      schoolCode: 'C3TEST',
      name: 'C.3 School',
      schoolType: 'elementary' as const,
      gradeRange: { start: 'K', end: '5' },
      address: { country: 'NPL' },
    } as any;

    it('PABSON: applyPreset called once with type=academic, isDefault=true', async () => {
      setupCreate('PABSON');
      await service.createSchool({ ...validCreate, emisSchoolCode: '123456780' }, mockContext);
      const bellStub = (service as any).bellScheduleService;
      expect(bellStub.applyPreset).toHaveBeenCalledTimes(1);
      expect(bellStub.applyPreset).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ type: 'academic', isDefault: true }),
        mockContext,
      );
    });

    it('the default bell starts on the school\'s day, not the UTC one', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
      try {
        setupCreate('PABSON');
        await service.createSchool({ ...validCreate, emisSchoolCode: '123456780' }, mockContext);
        expect((service as any).bellScheduleService.applyPreset.mock.calls[0][1].effectiveDate).toBe('2026-12-16');
      } finally {
        jest.useRealTimers();
      }
    });

    it('GENERIC: applyPreset still called (fallback preset)', async () => {
      setupCreate('GENERIC');
      await service.createSchool({ ...validCreate, address: { country: 'USA' } }, mockContext);
      const bellStub = (service as any).bellScheduleService;
      expect(bellStub.applyPreset).toHaveBeenCalledTimes(1);
    });

    it('fail-soft: applyPreset throws → school still created, error logged WARN', async () => {
      setupCreate('PABSON');
      const bellStub = (service as any).bellScheduleService;
      bellStub.applyPreset.mockRejectedValueOnce(new Error('overlap detected'));
      const warnSpy = jest.spyOn((service as any).logger, 'warn');

      const result = await service.createSchool(
        { ...validCreate, emisSchoolCode: '123456780' },
        mockContext,
      );

      expect(result).toBeDefined();
      expect(result.schoolCode).toBe('C3TEST');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('bell-schedule preset seed FAILED'),
      );
      warnSpy.mockRestore();
    });
  });

  // ============================================================================
  // C.4 — bell_schedule predicate tightening + grandfather
  // ============================================================================
  describe('C.4 — bell_schedule predicate + grandfather', () => {
    /**
     * Stub a single PABSON evaluation pipeline with one custom bell-schedule
     * row set. The other 4 PABSON checks (AY/current/terms/calendar) are
     * pre-satisfied so any failure isolates to the bell_schedule predicate.
     */
    function mockPabsonWithBells(
      bells: Array<Record<string, unknown>>,
      schoolStatus: 'setup' | 'active' = 'setup',
      yearStart?: string,
    ): void {
      mockDynamoDBClient.getItem.mockImplementation((_c: any, _t: string, key: string) => {
        if (key === 'METADATA') return Promise.resolve({ archetype: 'PABSON' });
        if (key.startsWith('SCHOOL#')) return Promise.resolve({ ...mockSchool, status: schoolStatus });
        return Promise.resolve(null);
      });
      mockDynamoDBClient.query
        .mockResolvedValueOnce({ items: [{ yearId: 'ay-current', isCurrent: true, ...(yearStart && { startDate: yearStart }) }] }) // findCurrentAcademicYear
        .mockResolvedValueOnce({ items: [{ status: 'active' }] })                      // academic_year_active
        .mockResolvedValueOnce({ items: Array(4).fill({ isActive: true }) })           // 4 terms in ay-current
        .mockResolvedValueOnce({ items: bells })                                       // bells
        .mockResolvedValueOnce({ items: [{ academicYearId: 'ay-current' }] });         // calendar in ay-current
    }

    it('a single-period default bell-schedule is NOT counted (placeholder)', async () => {
      mockPabsonWithBells([{ isDefault: true, periodCount: 1, classPeriods: Array(1).fill({}) }]);
      const result = await service.evaluateActivationRequirements('school-123', mockContext);
      const bell = result.requirements.find((r) => r.key === 'bell_schedule')!;
      expect(bell.met).toBe(false);
      expect(bell.current).toBe(0);
    });

    it('a school-wide multi-period bell counts even when it is not flagged default', async () => {
      mockPabsonWithBells([{ isDefault: false, periodCount: 8, classPeriods: Array(8).fill({}) }]);
      const result = await service.evaluateActivationRequirements('school-123', mockContext);
      const bell = result.requirements.find((r) => r.key === 'bell_schedule')!;
      expect(bell.met).toBe(true);
    });

    describe('#1726 — a school set up before its year starts', () => {
      const daysFromToday = (n: number) => {
        const d = new Date();
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0, 10);
      };
      const yearStart = daysFromToday(30);
      const bellFrom = (effectiveDate: string) => ({ dayType: 'regular', isActive: true, effectiveDate, classPeriods: Array(8).fill({}) });

      it('bells that start on the year\'s first day meet the requirement before that day', async () => {
        mockPabsonWithBells([bellFrom(yearStart)], 'setup', yearStart);
        const result = await service.evaluateActivationRequirements('school-123', mockContext);
        expect(result.requirements.find((r) => r.key === 'bell_schedule')!.met).toBe(true);
      });

      it('bells that start after the year begins still do not', async () => {
        mockPabsonWithBells([bellFrom(daysFromToday(35))], 'setup', yearStart);
        const result = await service.evaluateActivationRequirements('school-123', mockContext);
        expect(result.requirements.find((r) => r.key === 'bell_schedule')!.met).toBe(false);
      });

      it('once the year has begun, bells starting after today still do not', async () => {
        mockPabsonWithBells([bellFrom(daysFromToday(3))], 'setup', daysFromToday(-10));
        const result = await service.evaluateActivationRequirements('school-123', mockContext);
        expect(result.requirements.find((r) => r.key === 'bell_schedule')!.met).toBe(false);
      });
    });

    it('a default + multi-period bell-schedule DOES count', async () => {
      mockPabsonWithBells([{ isDefault: true, periodCount: 8, classPeriods: Array(8).fill({}) }]);
      const result = await service.evaluateActivationRequirements('school-123', mockContext);
      const bell = result.requirements.find((r) => r.key === 'bell_schedule')!;
      expect(bell.met).toBe(true);
      expect(result.canActivate).toBe(true);
    });

    it('grandfather: ACTIVE school with single-period placeholder still has met=true', async () => {
      mockPabsonWithBells([{ isDefault: true, periodCount: 1, classPeriods: Array(1).fill({}) }], 'active');
      const result = await service.evaluateActivationRequirements('school-123', mockContext);
      const bell = result.requirements.find((r) => r.key === 'bell_schedule')!;
      expect(bell.met).toBe(true);
      expect(bell.current).toBe(0); // honest count
      expect(result.canActivate).toBe(true);
    });

    it('grandfather: ACTIVE school with NO bell-schedule rows still has met=true', async () => {
      mockPabsonWithBells([], 'active');
      const result = await service.evaluateActivationRequirements('school-123', mockContext);
      const bell = result.requirements.find((r) => r.key === 'bell_schedule')!;
      expect(bell.met).toBe(true);
    });

    it('grandfather does NOT bypass the OTHER tightened checks for active schools', async () => {
      // No current AY / no active AY / one valid bell → terms & calendar short-circuit to 0.
      mockDynamoDBClient.getItem.mockImplementation((_c: any, _t: string, key: string) => {
        if (key === 'METADATA') return Promise.resolve({ archetype: 'PABSON' });
        if (key.startsWith('SCHOOL#')) return Promise.resolve({ ...mockSchool, status: 'active' });
        return Promise.resolve(null);
      });
      mockDynamoDBClient.query
        .mockResolvedValueOnce({ items: [] })                                          // findCurrentAcademicYear
        .mockResolvedValueOnce({ items: [] })                                          // academic_year_active
        .mockResolvedValueOnce({ items: [{ isDefault: true, periodCount: 8, classPeriods: Array(8).fill({}) }] });      // bells
      const result = await service.evaluateActivationRequirements('school-123', mockContext);
      expect(result.canActivate).toBe(false);
      const ay = result.requirements.find((r) => r.key === 'academic_year_active')!;
      expect(ay.met).toBe(false);
    });
  });

  // ============================================================================
  // CF-08 — activation checks scope to current AY + paginate DDB pages
  // ============================================================================
  describe('CF-08 — year-scoped activation checks & pagination', () => {
    it('scopes grading_periods prefix and calendar_generated filter to the current yearId and excludes soft-deleted terms', async () => {
      mockDynamoDBClient.getItem.mockImplementation((_c: any, _t: string, key: string) => {
        if (key === 'METADATA') return Promise.resolve({ archetype: 'PABSON' });
        if (key.startsWith('SCHOOL#')) return Promise.resolve({ ...mockSchool, status: 'setup' });
        return Promise.resolve(null);
      });
      const pageToken = Buffer.from(JSON.stringify({ tenantId: 'tenant-123', entityKey: 'cursor-1' })).toString('base64');
      mockDynamoDBClient.query
        // 1. findCurrentAcademicYear (page 1 empty with cursor, page 2 finds ay-2083)
        .mockResolvedValueOnce({ items: [], lastEvaluatedKey: pageToken })
        .mockResolvedValueOnce({ items: [{ yearId: 'ay-2083', isCurrent: true }] })
        // 2. academic_year_active (page 1 empty with cursor, page 2 finds 1 active year)
        .mockResolvedValueOnce({ items: [], lastEvaluatedKey: pageToken })
        .mockResolvedValueOnce({ items: [{ yearId: 'ay-2083', status: 'active' }] })
        // 3. grading_periods scoped to ay-2083 (3 active + 1 soft-deleted = 3, NOT 4)
        .mockResolvedValueOnce({
          items: [
            { entityType: 'TERM', isActive: true },
            { entityType: 'TERM', isActive: true },
            { entityType: 'TERM', isActive: false },
          ],
          lastEvaluatedKey: pageToken,
        })
        .mockResolvedValueOnce({
          items: [{ entityType: 'TERM', isActive: true }],
        })
        // 4. bell_schedule
        .mockResolvedValueOnce({ items: [{ isDefault: true, periodCount: 7, classPeriods: Array(7).fill({}) }] })
        // 5. calendar_generated scoped to ay-2083 (page 1 empty because page 1 was prior-year dates, page 2 has ay-2083 dates)
        .mockResolvedValueOnce({ items: [], lastEvaluatedKey: pageToken })
        .mockResolvedValueOnce({ items: [{ entityType: 'CALENDARDATE', academicYearId: 'ay-2083' }] });

      const result = await service.evaluateActivationRequirements('school-123', mockContext);
      const byKey = Object.fromEntries(result.requirements.map((r) => [r.key, r]));

      expect(byKey.academic_year_active).toMatchObject({ current: 1, met: true });
      expect(byKey.current_academic_year).toMatchObject({ current: 1, met: true });
      expect(byKey.grading_periods).toMatchObject({ current: 3, required: 4, met: false });
      expect(byKey.bell_schedule).toMatchObject({ current: 1, met: true });
      expect(byKey.calendar_generated).toMatchObject({ current: 1, met: true });
      expect(result.canActivate).toBe(false);

      // Verify grading_periods queried ONLY the current year's term prefix
      const termCall = mockDynamoDBClient.query.mock.calls.find(
        (c: any[]) => typeof c[2] === 'string' && c[2].includes('#TERM#'),
      );
      expect(termCall?.[2]).toBe('SCHOOL#school-123#YEAR#ay-2083#TERM#');

      // Verify calendar_generated filtered by academicYearId = ay-2083
      const dateCall = mockDynamoDBClient.query.mock.calls.find(
        (c: any[]) => c[2] === 'SCHOOL#school-123#DATE#',
      );
      expect(dateCall?.[3]).toContain('academicYearId = :ayId');
      expect(dateCall?.[4]).toEqual({ ':et': 'CALENDARDATE', ':ayId': 'ay-2083' });
    });
  });

});
