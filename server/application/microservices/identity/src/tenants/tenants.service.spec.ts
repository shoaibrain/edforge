/**
 * TenantsService Unit Tests — Workspace Settings Lazy-Creation with Country
 */

import { Test, TestingModule } from '@nestjs/testing';
import { TenantsService } from './tenants.service';
import { setTenantPoolDirectory, type TenantPoolDirectory } from '@app/auth';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { RequestContext, GlobalRole } from '../common/entities/base.entity';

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

  describe('getMyWorkspaceSettings — isInternalTenant', () => {
    const settings = {
      tenantId: 'tenant-123', entityKey: 'SETTINGS#WORKSPACE', regional: {}, branding: {}, policies: {},
      isLocked: false, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    };
    const flag = async (metadata: unknown) => {
      mockDynamoDBClientService.getItem.mockResolvedValueOnce(settings).mockResolvedValueOnce(metadata);
      return (await service.getMyWorkspaceSettings('tenant-123', mockContext)).isInternalTenant;
    };

    it('is true for internal-dev tags only', async () => {
      expect(await flag({ tenantTag: 'internal-dev' })).toBe(true);
      expect(await flag({ tenantTag: 'internal-dev-rehearsal' })).toBe(true);
    });

    it('is false for production, an untagged tenant and a missing METADATA row', async () => {
      expect(await flag({ tenantTag: 'production' })).toBe(false);
      expect(await flag({})).toBe(false);
      expect(await flag(undefined)).toBe(false);
    });

    it('lazy-creates from the tenant row it already read, without reading it again', async () => {
      mockDynamoDBClientService.getItem
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ tenantId: 'tenant-123', name: 'Nepal School', country: 'NPL', tenantTag: 'internal-dev' });
      mockDynamoDBClientService.putItem.mockResolvedValue(undefined);
      const out = await service.getMyWorkspaceSettings('tenant-123', mockContext);
      expect(mockDynamoDBClientService.getItem).toHaveBeenCalledTimes(2);
      expect(out.branding.organizationName).toBe('Nepal School');
      expect(out.regional.defaultCurrency).toBe('NPR');
      expect(out.isInternalTenant).toBe(true);
    });

    it('is false, with a warning, when the tenant row cannot be read', async () => {
      mockDynamoDBClientService.getItem.mockResolvedValueOnce(settings).mockRejectedValueOnce(new Error('throttled'));
      const out = await service.getMyWorkspaceSettings('tenant-123', mockContext);
      expect(out.isInternalTenant).toBe(false);
    });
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

  describe('updateTenant — status is not tenant-editable', () => {
    it('refuses a status change before reading or writing anything', async () => {
      mockDynamoDBClientService.getItem.mockClear();
      mockDynamoDBClientService.updateItem.mockClear();
      await expect(
        service.updateTenant('tenant-123', { status: 'suspended' } as never, mockContext),
      ).rejects.toThrow(/operator-controlled/);
      expect(mockDynamoDBClientService.getItem).not.toHaveBeenCalled();
      expect(mockDynamoDBClientService.updateItem).not.toHaveBeenCalled();
    });

    it('still lets a tenant admin update the name', async () => {
      mockDynamoDBClientService.getItem.mockResolvedValueOnce({ tenantId: 'tenant-123', name: 'Old' });
      mockDynamoDBClientService.updateItem.mockResolvedValueOnce({ tenantId: 'tenant-123', name: 'New' });
      await service.updateTenant('tenant-123', { name: 'New' } as never, mockContext);
      expect(mockDynamoDBClientService.updateItem).toHaveBeenCalledTimes(1);
      expect(mockDynamoDBClientService.updateItem.mock.calls[0][3]).not.toContain('#status');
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
  });

  describe('#1785 signInConfig — public, before sign-in', () => {
    const SHARED = { userPoolId: 'shared-pool', appClientId: 'shared-client' };
    let poolFor: jest.Mock;
    beforeEach(() => {
      poolFor = jest.fn(async (tenantId: string) => (tenantId === 't-own' ? { userPoolId: 'own-pool', appClientId: 'own-client', migrating: true } : SHARED));
      setTenantPoolDirectory({ poolFor } as unknown as TenantPoolDirectory);
      process.env.AWS_REGION = 'ap-south-1';
    });
    afterEach(() => setTenantPoolDirectory(undefined));

    it('returns the own pool of the tenant on that subdomain, with the migrating mark, and nothing else', async () => {
      mockDynamoDBClientService.queryGSI.mockResolvedValueOnce({ items: [{ tenantId: 't-own', name: 'Secret School', status: 'active' }] });
      const out = await service.signInConfig('  Own-School ');
      expect(out).toEqual({ userPoolId: 'own-pool', appClientId: 'own-client', region: 'ap-south-1', migrating: true });
      expect(mockDynamoDBClientService.queryGSI).toHaveBeenLastCalledWith(expect.anything(), 'GSI1', 'SUBDOMAIN#own-school', 'TENANT', 'eq', undefined, undefined, undefined, 1);
      expect(mockDynamoDBClientService.getClient).not.toHaveBeenCalledWith(expect.anything(), expect.anything());
    });

    it('answers an unknown subdomain exactly like a tenant still on the shared pool', async () => {
      mockDynamoDBClientService.queryGSI.mockResolvedValueOnce({ items: [] });
      const unknown = await service.signInConfig('nobody-here');
      mockDynamoDBClientService.queryGSI.mockResolvedValueOnce({ items: [{ tenantId: 't-shared' }] });
      const shared = await service.signInConfig('shared-school');
      expect(unknown).toEqual({ ...SHARED, region: 'ap-south-1', migrating: false });
      expect(shared).toEqual(unknown);
    });

    it('refuses a malformed subdomain before any read', async () => {
      mockDynamoDBClientService.queryGSI.mockClear();
      for (const bad of ['', '-x', 'x-', 'a_b', 'a.b', 'a'.repeat(64), undefined]) {
        await expect(service.signInConfig(bad)).rejects.toThrow('subdomain is invalid');
      }
      expect(mockDynamoDBClientService.queryGSI).not.toHaveBeenCalled();
      expect(poolFor).not.toHaveBeenCalled();
    });
  });
});
