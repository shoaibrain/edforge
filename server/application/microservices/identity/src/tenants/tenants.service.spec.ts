/**
 * TenantsService Unit Tests — Workspace Settings Lazy-Creation with Country
 */

import { Test, TestingModule } from '@nestjs/testing';
import { TenantsService } from './tenants.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { RequestContext, GlobalRole } from '../common/entities/base.entity';
import { updateWorkspaceSettingsSchema } from '@aibrains/shared-types';
import { AuditAction, AuditLoggerService } from '@app/logger';

describe('TenantsService', () => {
  let service: TenantsService;

  const mockContext: RequestContext = {
    userId: 'admin-user-id',
    tenantId: 'tenant-123',
    email: 'admin@test.com',
    globalRole: 'TenantAdmin' as GlobalRole,
    jwtToken: 'mock-jwt-token',
  };

  const mockDynamoDBClientService = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getSystemClient: jest.fn().mockReturnValue({ send: jest.fn() }),
    getItem: jest.fn(),
    putItem: jest.fn(),
    updateItem: jest.fn(),
    deleteItem: jest.fn(),
    query: jest.fn(),
    queryGSI: jest.fn(),
    batchWrite: jest.fn(),
    transactWrite: jest.fn(),
    getTableName: jest.fn().mockReturnValue('test-table'),
  };

  // A-WS2.T1: TenantsService now emits WorkspaceSettingsUpdated on PATCH.
  // Mock the publisher; assertions on emit behavior live in dedicated tests.
  const mockIdentityEventsService = {
    publishWorkspaceSettingsUpdated: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: DynamoDBClientService,
          useValue: mockDynamoDBClientService,
        },
        {
          provide: IdentityEventsService,
          useValue: mockIdentityEventsService,
        },
        {
          provide: TenantsService,
          useFactory: (db: DynamoDBClientService, ev: IdentityEventsService) =>
            new TenantsService(db, ev),
          inject: [DynamoDBClientService, IdentityEventsService],
        },
      ],
    }).compile();

    service = module.get<TenantsService>(TenantsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getWorkspaceSettings — lazy-creation with country', () => {
    it('should create Nepal defaults when tenant has country NPL', async () => {
      // First call: no existing workspace settings
      // Second call: tenant metadata with country
      mockDynamoDBClientService.getItem
        .mockResolvedValueOnce(null) // SETTINGS#WORKSPACE not found
        .mockResolvedValueOnce({     // METADATA found
          tenantId: 'tenant-123',
          entityKey: 'METADATA',
          entityType: 'TENANT',
          name: 'Nepal School',
          country: 'NPL',
        });
      mockDynamoDBClientService.putItem.mockResolvedValue(undefined);

      const result = await service.getWorkspaceSettings('tenant-123', mockContext);

      expect(result.regional.defaultCurrency).toBe('NPR');
      expect(result.regional.defaultTimezone).toBe('Asia/Kathmandu');
      expect(result.regional.defaultCalendarSystem).toBe('bikram_sambat');
      expect(result.regional.enableDualDateDisplay).toBe(true);
      expect(result.regional.defaultNumberFormat).toBe('south_asian');
      expect(result.regional.defaultLocale).toBe('ne-NP');
      expect(result.regional.defaultTimeFormat).toBe('24h');
      expect(result.branding.organizationName).toBe('Nepal School');

      // Verify putItem was called to persist the lazy-created settings
      expect(mockDynamoDBClientService.putItem).toHaveBeenCalledTimes(1);
    });

    it('should create US defaults when tenant has no country', async () => {
      mockDynamoDBClientService.getItem
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          tenantId: 'tenant-123',
          entityKey: 'METADATA',
          entityType: 'TENANT',
          name: 'US School',
        });
      mockDynamoDBClientService.putItem.mockResolvedValue(undefined);

      const result = await service.getWorkspaceSettings('tenant-123', mockContext);

      expect(result.regional.defaultCurrency).toBe('USD');
      expect(result.regional.defaultTimezone).toBe('America/New_York');
      expect(result.regional.defaultCalendarSystem).toBe('gregorian');
      expect(result.regional.enableDualDateDisplay).toBe(false);
      expect(result.regional.defaultNumberFormat).toBe('international');
    });

    it('should fall back to address.country when top-level country is absent', async () => {
      mockDynamoDBClientService.getItem
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          tenantId: 'tenant-123',
          entityKey: 'METADATA',
          entityType: 'TENANT',
          name: 'Nepal School via Address',
          address: { country: 'NPL', city: 'Kathmandu', state: 'Bagmati', zipCode: '44600', street1: 'Main St' },
        });
      mockDynamoDBClientService.putItem.mockResolvedValue(undefined);

      const result = await service.getWorkspaceSettings('tenant-123', mockContext);

      expect(result.regional.defaultCurrency).toBe('NPR');
      expect(result.regional.defaultCalendarSystem).toBe('bikram_sambat');
      expect(result.regional.defaultTimezone).toBe('Asia/Kathmandu');
    });

    it('should create India defaults when tenant has country IND', async () => {
      mockDynamoDBClientService.getItem
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          tenantId: 'tenant-123',
          entityKey: 'METADATA',
          entityType: 'TENANT',
          name: 'India School',
          country: 'IND',
        });
      mockDynamoDBClientService.putItem.mockResolvedValue(undefined);

      const result = await service.getWorkspaceSettings('tenant-123', mockContext);

      expect(result.regional.defaultCurrency).toBe('INR');
      expect(result.regional.defaultTimezone).toBe('Asia/Kolkata');
      expect(result.regional.defaultCalendarSystem).toBe('gregorian');
      expect(result.regional.defaultNumberFormat).toBe('south_asian');
      expect(result.regional.defaultLocale).toBe('en-IN');
      expect(result.regional.defaultWeekStartsOn).toBe('monday');
    });

    it('should parse JSON string regional/branding/policies from Lambda-provisioned data', async () => {
      const lambdaProvisionedSettings = {
        tenantId: 'tenant-123',
        entityKey: 'SETTINGS#WORKSPACE',
        entityType: 'WORKSPACE_SETTINGS',
        regional: JSON.stringify({
          defaultCurrency: 'NPR',
          defaultTimezone: 'Asia/Kathmandu',
          defaultCalendarSystem: 'bikram_sambat',
          enableDualDateDisplay: true,
          defaultNumberFormat: 'south_asian',
          defaultLocale: 'ne-NP',
          defaultDateFormat: 'DD/MM/YYYY',
          defaultTimeFormat: '24h',
          defaultWeekStartsOn: 'sunday',
        }),
        branding: JSON.stringify({ organizationName: 'Nepal School' }),
        policies: JSON.stringify({ defaultAttendancePolicy: 'daily_presence' }),
        isLocked: false,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };

      mockDynamoDBClientService.getItem.mockResolvedValueOnce(lambdaProvisionedSettings);

      const result = await service.getWorkspaceSettings('tenant-123', mockContext);

      // regional should be a parsed object, not a string
      expect(result.regional.defaultCurrency).toBe('NPR');
      expect(result.regional.defaultCalendarSystem).toBe('bikram_sambat');
      expect(result.branding.organizationName).toBe('Nepal School');
      expect(result.policies.defaultAttendancePolicy).toBe('daily_presence');
    });

    it('should return existing settings without re-creation', async () => {
      const existingSettings = {
        tenantId: 'tenant-123',
        entityKey: 'SETTINGS#WORKSPACE',
        entityType: 'WORKSPACE_SETTINGS',
        regional: {
          defaultCurrency: 'NPR',
          defaultTimezone: 'Asia/Kathmandu',
          defaultCalendarSystem: 'bikram_sambat',
          enableDualDateDisplay: true,
          defaultNumberFormat: 'south_asian',
          defaultLocale: 'ne-NP',
          defaultDateFormat: 'DD/MM/YYYY',
          defaultTimeFormat: '24h',
          defaultWeekStartsOn: 'sunday',
        },
        branding: { organizationName: 'Nepal School' },
        policies: { defaultAttendancePolicy: 'daily_presence' },
        isLocked: false,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };

      mockDynamoDBClientService.getItem.mockResolvedValueOnce(existingSettings);

      const result = await service.getWorkspaceSettings('tenant-123', mockContext);

      expect(result.regional.defaultCurrency).toBe('NPR');
      // putItem should NOT be called — settings already exist
      expect(mockDynamoDBClientService.putItem).not.toHaveBeenCalled();
      // getItem should only be called once (for settings, not for tenant metadata)
      expect(mockDynamoDBClientService.getItem).toHaveBeenCalledTimes(1);
    });
  });

  describe('completeOnboarding', () => {
    it('should set onboardingCompletedAt and return timestamp', async () => {
      mockDynamoDBClientService.updateItem.mockResolvedValueOnce({});

      const result = await service.completeOnboarding('tenant-123', mockContext);

      expect(result.completed).toBe(true);
      expect(result.onboardingCompletedAt).toBeDefined();
      expect(mockDynamoDBClientService.updateItem).toHaveBeenCalledTimes(1);

      // Verify the update expression includes both fields
      const updateCall = mockDynamoDBClientService.updateItem.mock.calls[0];
      const updateExpression = updateCall[3] as string;
      expect(updateExpression).toContain('onboardingCompletedAt');
      expect(updateExpression).toContain('workspaceConfirmedAt');
    });

    it('should be idempotent — calling twice does not error', async () => {
      mockDynamoDBClientService.updateItem.mockResolvedValue({});

      const result1 = await service.completeOnboarding('tenant-123', mockContext);
      const result2 = await service.completeOnboarding('tenant-123', mockContext);

      expect(result1.completed).toBe(true);
      expect(result2.completed).toBe(true);
      expect(mockDynamoDBClientService.updateItem).toHaveBeenCalledTimes(2);
    });
  });

  describe('A-WS2.T1 — updateWorkspaceSettings emits WorkspaceSettingsUpdated', () => {
    /**
     * Helpers to seed an existing-settings response so updateWorkspaceSettings
     * passes the lock check and reaches the DDB update + emit.
     */
    const existingSettings = {
      tenantId: 'tenant-123',
      regional: {
        defaultTimezone: 'Asia/Kathmandu',
        defaultLocale: 'ne-NP',
        defaultDateFormat: 'DD/MM/YYYY',
        defaultTimeFormat: '24h',
        defaultWeekStartsOn: 'sunday',
        defaultCurrency: 'NPR',
        defaultCalendarSystem: 'bikram_sambat',
        enableDualDateDisplay: true,
        defaultNumberFormat: 'south_asian',
      },
      branding: { organizationName: 'Test School' },
      policies: { defaultAttendancePolicy: 'daily_presence' },
      isLocked: false,
    };

    it('emits WorkspaceSettingsUpdated with the changed sections', async () => {
      mockDynamoDBClientService.getItem.mockResolvedValueOnce(existingSettings);
      mockDynamoDBClientService.updateItem.mockResolvedValueOnce({
        ...existingSettings,
        regional: { ...existingSettings.regional, defaultTimezone: 'America/New_York' },
      });

      await service.updateWorkspaceSettings(
        'tenant-123',
        { regional: { defaultTimezone: 'America/New_York' } },
        mockContext,
      );

      expect(mockIdentityEventsService.publishWorkspaceSettingsUpdated).toHaveBeenCalledTimes(1);
      expect(mockIdentityEventsService.publishWorkspaceSettingsUpdated).toHaveBeenCalledWith(
        'tenant-123',
        ['regional'],
      );
    });

    it('reports multiple changed sections when several are updated together', async () => {
      mockDynamoDBClientService.getItem.mockResolvedValueOnce(existingSettings);
      mockDynamoDBClientService.updateItem.mockResolvedValueOnce(existingSettings);

      await service.updateWorkspaceSettings(
        'tenant-123',
        {
          regional: { defaultTimezone: 'America/New_York' },
          branding: { organizationName: 'Renamed School' },
        },
        mockContext,
      );

      expect(mockIdentityEventsService.publishWorkspaceSettingsUpdated).toHaveBeenCalledWith(
        'tenant-123',
        ['regional', 'branding'],
      );
    });

    it('does NOT emit when the update is a no-op (empty body)', async () => {
      mockDynamoDBClientService.getItem.mockResolvedValueOnce(existingSettings);

      await service.updateWorkspaceSettings('tenant-123', {}, mockContext);

      // updateItem should not be called either — service short-circuits.
      expect(mockDynamoDBClientService.updateItem).not.toHaveBeenCalled();
      expect(mockIdentityEventsService.publishWorkspaceSettingsUpdated).not.toHaveBeenCalled();
    });

    it('PATCH succeeds even when the EventBridge emit fails (non-blocking)', async () => {
      mockDynamoDBClientService.getItem.mockResolvedValueOnce(existingSettings);
      mockDynamoDBClientService.updateItem.mockResolvedValueOnce(existingSettings);
      // Simulate a publisher failure (e.g., bus throttled). The service consumes
      // the emit as `void promise` (fire-and-forget), so we pre-attach a no-op
      // catch to the rejected promise — otherwise Node 22's default
      // `--unhandled-rejections=throw` aborts the worker. The source still sees a
      // rejected promise; behavior under test is unchanged.
      mockIdentityEventsService.publishWorkspaceSettingsUpdated.mockImplementationOnce(() => {
        const rejected = Promise.reject(new Error('eventbridge throttled'));
        rejected.catch(() => undefined);
        return rejected;
      });

      // Should NOT throw — emit is fire-and-forget (void).
      await expect(
        service.updateWorkspaceSettings(
          'tenant-123',
          { regional: { defaultTimezone: 'America/New_York' } },
          mockContext,
        ),
      ).resolves.toBeDefined();
    });

    describe('FIN-7.3 refund approval policy', () => {
      it('the PATCH body accepts the two fields and refuses a negative threshold', () => {
        expect(
          updateWorkspaceSettingsSchema.parse({ policies: { refundApprovalEnabled: true, refundApprovalThreshold: 1000 } }).policies,
        ).toEqual({ refundApprovalEnabled: true, refundApprovalThreshold: 1000 });
        expect(updateWorkspaceSettingsSchema.safeParse({ policies: { refundApprovalThreshold: -1 } }).success).toBe(false);
      });

      it('is merged into policies without wiping the attendance policy, even while the workspace is locked', async () => {
        mockDynamoDBClientService.getItem.mockResolvedValueOnce({ ...existingSettings, isLocked: true });
        mockDynamoDBClientService.updateItem.mockResolvedValueOnce({
          ...existingSettings,
          policies: { defaultAttendancePolicy: 'daily_presence', refundApprovalEnabled: true, refundApprovalThreshold: 1000 },
        });

        const result = await service.updateWorkspaceSettings(
          'tenant-123',
          { policies: { refundApprovalEnabled: true, refundApprovalThreshold: 1000 } },
          mockContext,
        );

        const values = mockDynamoDBClientService.updateItem.mock.calls[0][4];
        expect(values[':policies']).toEqual({
          defaultAttendancePolicy: 'daily_presence',
          refundApprovalEnabled: true,
          refundApprovalThreshold: 1000,
        });
        expect(result.policies).toMatchObject({ refundApprovalEnabled: true, refundApprovalThreshold: 1000 });
      });

      it('audits the change with before and after; an unrelated policy edit is not audited as one', async () => {
        const audit = jest.spyOn(AuditLoggerService.prototype, 'log').mockImplementation(() => undefined);
        mockDynamoDBClientService.getItem.mockResolvedValueOnce(existingSettings);
        mockDynamoDBClientService.updateItem.mockResolvedValueOnce(existingSettings);

        await service.updateWorkspaceSettings(
          'tenant-123',
          { policies: { refundApprovalEnabled: true, refundApprovalThreshold: 1000 } },
          mockContext,
        );

        expect(audit).toHaveBeenCalledWith(
          AuditAction.TENANT_UPDATED,
          expect.objectContaining({ tenantId: 'tenant-123', userId: 'admin-user-id' }),
          { type: 'WORKSPACE_SETTINGS', id: 'tenant-123' },
          {
            setting: 'policies.refundApproval',
            before: { refundApprovalEnabled: null, refundApprovalThreshold: null },
            after: { refundApprovalEnabled: true, refundApprovalThreshold: 1000 },
          },
        );

        audit.mockClear();
        mockDynamoDBClientService.getItem.mockResolvedValueOnce(existingSettings);
        mockDynamoDBClientService.updateItem.mockResolvedValueOnce(existingSettings);
        await service.updateWorkspaceSettings(
          'tenant-123',
          { policies: { defaultAttendancePolicy: 'per_section_granular' } },
          mockContext,
        );
        expect(audit).not.toHaveBeenCalled();
        audit.mockRestore();
      });
    });
  });
});
