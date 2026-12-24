/**
 * BrandingService Unit Tests — Sprint C.0-followup C.0-fu.3.
 *
 * Establishes the missing test coverage flagged by the 2026-05-25 audit.
 * Mocks DynamoDBClientService + S3PresignerService + AuditedWriteService
 * so the runtime credential flow (TVM → STS → S3 SDK) is fully isolated.
 *
 * Coverage focus:
 *   1. getBranding — happy path with full assets, partial assets, no
 *      branding, missing school (404).
 *   2. presignUploadUrl — MIME allowlist, size limits, school existence,
 *      tenant-scoped S3 key construction.
 *   3. updateBranding — partial merge, version bump, tenant-scope key
 *      validation, audit emission.
 *   4. C.0-fu.2 specific — `urls` field present iff branding has ≥1
 *      S3-backed asset, absent otherwise.
 */

import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { BrandingService } from './branding.service';
import { TenantObjectStorageService } from '../common/services/tenant-object-storage.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { S3PresignerService } from '../common/services/s3-presigner.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { RequestContext, GlobalRole, EntityKeyBuilder } from '../common/entities/base.entity';
import { School } from '../common/entities/school.entity';
import { tenantFlagKey } from '@app/common-utils/academic-flags';
import { updateBrandingRequestSchema } from './branding.types';

describe('BrandingService', () => {
  let service: BrandingService;
  let mockDynamoDBClient: any;
  let mockS3Presigner: any;
  let mockAuditedWrite: any;
  let mockObjectStorage: any;

  const TENANT_ID = '11111111-1111-4111-8111-000000000003';
  const SCHOOL_ID = '11111111-1111-4111-8111-000000000007';
  const USER_ID = 'admin-user-id';

  const mockContext: RequestContext = {
    userId: USER_ID,
    tenantId: TENANT_ID,
    email: 'admin@example.com',
    globalRole: 'TenantAdmin' as GlobalRole,
    jwtToken: 'mock-jwt-token',
  };

  const mockSchoolWithoutBranding: School = {
    tenantId: TENANT_ID,
    entityKey: EntityKeyBuilder.school(SCHOOL_ID),
    entityType: 'SCHOOL',
    schoolId: SCHOOL_ID,
    schoolCode: 'SCH001',
    name: 'Sunshine Private Academy',
    schoolType: 'private',
    gradeRange: { start: 'ECD', end: '10' },
    status: 'active',
    timezone: 'Asia/Kathmandu',
    locale: 'ne-NP',
    academicCalendarType: 'annual',
    calendarSystem: 'bikram_sambat',
    createdAt: '2026-01-01T00:00:00Z',
    createdBy: 'system',
    updatedAt: '2026-01-01T00:00:00Z',
    updatedBy: 'system',
    version: 1,
  };

  const tenantKeyPrefix = `tenants/${TENANT_ID}/schools/${SCHOOL_ID}/branding`;

  beforeEach(async () => {
    mockDynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(),
      updateItem: jest.fn(),
      getTableName: jest.fn().mockReturnValue('edforge-identity-basic'),
    };
    mockS3Presigner = {
      getBucketName: jest.fn().mockReturnValue('edforge-pdf-assets-257526644020-ap-south-1'),
      presignPut: jest.fn().mockResolvedValue('https://s3-presigned-put-url'),
      presignGet: jest.fn().mockImplementation((_jwt, key) =>
        Promise.resolve(`https://s3-presigned-get/${key}?sig=mocked`),
      ),
    };
    mockAuditedWrite = {
      emit: jest.fn().mockResolvedValue(undefined),
    };
    mockObjectStorage = { get: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BrandingService,
        { provide: DynamoDBClientService, useValue: mockDynamoDBClient },
        { provide: S3PresignerService, useValue: mockS3Presigner },
        { provide: AuditedWriteService, useValue: mockAuditedWrite },
        { provide: TenantObjectStorageService, useValue: mockObjectStorage },
      ],
    }).compile();

    service = module.get<BrandingService>(BrandingService);
  });

  // ============================================================
  // getBranding
  // ============================================================
  describe('getBranding', () => {
    it('returns { branding: null } when school has no branding sub-document', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);

      const result = await service.getBranding(SCHOOL_ID, mockContext);

      expect(result).toEqual({ branding: null });
      expect(result.urls).toBeUndefined();
      // C.0-fu.2 — no presign hops on the null path
      expect(mockS3Presigner.presignGet).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when school does not exist in tenant partition', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(undefined);

      await expect(service.getBranding(SCHOOL_ID, mockContext)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns raw S3 keys + signed GET URLs for every S3-backed asset present (C.0-fu.2)', async () => {
      const schoolWithFullBranding: School = {
        ...mockSchoolWithoutBranding,
        branding: {
          formalName: 'Sunshine Private Academy — Smoke',
          logoS3Key: `${tenantKeyPrefix}/logo/uuid.png`,
          principalSignatureS3Key: `${tenantKeyPrefix}/signature/uuid.png`,
          letterheadBackgroundS3Key: `${tenantKeyPrefix}/letterhead/uuid.pdf`,
          colorPalette: { primary: '#1F4E79', accent: '#FFC000' },
        },
      };
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithFullBranding);

      const result = await service.getBranding(SCHOOL_ID, mockContext);

      // Raw keys preserved (back-compat with C.0.7 clients)
      expect(result.branding?.logoS3Key).toBe(`${tenantKeyPrefix}/logo/uuid.png`);
      // Signed URLs minted for all 3 assets
      expect(result.urls?.logo).toMatch(/^https:\/\/s3-presigned-get\//);
      expect(result.urls?.principalSignature).toMatch(/^https:\/\/s3-presigned-get\//);
      expect(result.urls?.letterheadBackground).toMatch(/^https:\/\/s3-presigned-get\//);
      // Exactly 3 presign hops
      expect(mockS3Presigner.presignGet).toHaveBeenCalledTimes(3);
    });

    it('omits the urls field entirely when branding has no S3-backed assets (C.0-fu.2)', async () => {
      const schoolWithMetadataOnlyBranding: School = {
        ...mockSchoolWithoutBranding,
        branding: {
          formalName: 'Metadata-only branding',
          colorPalette: { primary: '#FF0000', accent: '#00FF00' },
          panNumber: '123456789',
        },
      };
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithMetadataOnlyBranding);

      const result = await service.getBranding(SCHOOL_ID, mockContext);

      expect(result.branding).toBeDefined();
      // No `urls: {}` noise — field is absent when no S3 keys to sign
      expect(result.urls).toBeUndefined();
      expect(mockS3Presigner.presignGet).not.toHaveBeenCalled();
    });

    it('returns partial urls when only some S3-backed assets are present (C.0-fu.2)', async () => {
      const schoolWithLogoOnly: School = {
        ...mockSchoolWithoutBranding,
        branding: {
          logoS3Key: `${tenantKeyPrefix}/logo/uuid.png`,
        },
      };
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithLogoOnly);

      const result = await service.getBranding(SCHOOL_ID, mockContext);

      expect(result.urls?.logo).toBeDefined();
      expect(result.urls?.principalSignature).toBeUndefined();
      expect(result.urls?.letterheadBackground).toBeUndefined();
      expect(mockS3Presigner.presignGet).toHaveBeenCalledTimes(1);
    });

    // ────────────────────────────────────────────────────────────
    // CodeRabbit catch on PR #195 — graceful degradation when
    // S3PresignerService.presignGet throws (transient TVM/STS hiccup,
    // S3 throttling, etc.). Without try/catch around each presign,
    // a single failure 500s the whole GET /branding response.
    // ────────────────────────────────────────────────────────────
    it('degrades gracefully when a single asset presign fails — other URLs still returned (C.0-fu.2)', async () => {
      const schoolWithAllAssets: School = {
        ...mockSchoolWithoutBranding,
        branding: {
          logoS3Key: `${tenantKeyPrefix}/logo/uuid.png`,
          principalSignatureS3Key: `${tenantKeyPrefix}/signature/uuid.png`,
          letterheadBackgroundS3Key: `${tenantKeyPrefix}/letterhead/uuid.pdf`,
        },
      };
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithAllAssets);

      // Make the signature presign reject; logo + letterhead still succeed
      mockS3Presigner.presignGet.mockImplementation((_jwt: string, key: string) => {
        if (key.includes('/signature/')) {
          return Promise.reject(new Error('STS throttle: TooManyRequests'));
        }
        return Promise.resolve(`https://s3-presigned-get/${key}?sig=mocked`);
      });

      const result = await service.getBranding(SCHOOL_ID, mockContext);

      // Branding data survives — the raw S3 keys are still on the response
      expect(result.branding?.principalSignatureS3Key).toBe(
        `${tenantKeyPrefix}/signature/uuid.png`,
      );
      // Successful presigns surface
      expect(result.urls?.logo).toMatch(/^https:\/\/s3-presigned-get\//);
      expect(result.urls?.letterheadBackground).toMatch(/^https:\/\/s3-presigned-get\//);
      // Failed presign is omitted (not present in the urls object) — the
      // frontend's fallback is to use the raw S3 key from `branding`.
      expect(result.urls?.principalSignature).toBeUndefined();
      // All three presigns were attempted
      expect(mockS3Presigner.presignGet).toHaveBeenCalledTimes(3);
    });

    it('returns urls: undefined when ALL asset presigns fail — branding still flows (C.0-fu.2)', async () => {
      const schoolWithAllAssets: School = {
        ...mockSchoolWithoutBranding,
        branding: {
          logoS3Key: `${tenantKeyPrefix}/logo/uuid.png`,
          principalSignatureS3Key: `${tenantKeyPrefix}/signature/uuid.png`,
          letterheadBackgroundS3Key: `${tenantKeyPrefix}/letterhead/uuid.pdf`,
        },
      };
      mockDynamoDBClient.getItem.mockResolvedValue(schoolWithAllAssets);

      mockS3Presigner.presignGet.mockRejectedValue(
        new Error('TVM unavailable: ServiceUnavailableException'),
      );

      // The crucial assertion: the call does NOT throw. Pre-fix, this rejected.
      const result = await service.getBranding(SCHOOL_ID, mockContext);

      expect(result.branding).toBeDefined();
      expect(result.branding?.logoS3Key).toBe(`${tenantKeyPrefix}/logo/uuid.png`);
      // urls field is absent (object had every key swallowed → empty → undefined)
      expect(result.urls).toBeUndefined();
      expect(mockS3Presigner.presignGet).toHaveBeenCalledTimes(3);
    });
  });

  // ============================================================
  // presignUploadUrl
  // ============================================================
  describe('removing school paper text', () => {
    const paper = { footerText: 'Old footer', footerTextNe: 'Old', taglineNe: 'Motto', typeface: 'serif', sealS3Key: `tenants/${TENANT_ID}/schools/${SCHOOL_ID}/branding/seal/a.png`, tagline: 'Keep me' };

    beforeEach(() => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSchoolPaper: 'on' }, identity: { acadSchoolPaper: 'on' } });
      mockDynamoDBClient.getItem.mockResolvedValue({ ...mockSchoolWithoutBranding, branding: paper });
    });
    afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

    it.each([null, ''])('%j removes the field and leaves the rest', async (empty) => {
      const patch = updateBrandingRequestSchema.parse({ footerText: empty, footerTextNe: empty, taglineNe: empty, typeface: empty, sealS3Key: empty });
      const { branding } = await service.updateBranding(SCHOOL_ID, patch, mockContext);
      expect(Object.keys(branding!).sort()).toEqual(['brandingVersionId', 'tagline']);
    });
  });

  describe('presignUploadUrl', () => {
    beforeEach(() => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);
    });

    it('mints a presigned PUT URL with tenant-scoped key for a valid logo upload', async () => {
      const result = await service.presignUploadUrl(
        SCHOOL_ID,
        { assetType: 'logo', contentType: 'image/png', contentLength: 67 },
        mockContext,
      );

      expect(result.uploadUrl).toBe('https://s3-presigned-put-url');
      expect(result.key).toMatch(
        new RegExp(`^tenants/${TENANT_ID}/schools/${SCHOOL_ID}/branding/logo/[0-9a-f-]{36}\\.png$`),
      );
      expect(result.expiresInSeconds).toBe(300);
      expect(mockS3Presigner.presignPut).toHaveBeenCalledWith(
        'mock-jwt-token',
        result.key,
        'image/png',
        67,
        300,
      );
    });

    it('rejects an SVG upload for the signature assetType (per per-asset MIME allowlist)', async () => {
      // SVG is allowed for neither logo nor signature
      await expect(
        service.presignUploadUrl(
          SCHOOL_ID,
          { assetType: 'signature', contentType: 'image/svg+xml', contentLength: 100 },
          mockContext,
        ),
      ).rejects.toThrow(UnsupportedMediaTypeException);
    });

    it('rejects an SVG logo upload; logos are PNG or JPEG only (#1569 BA20)', async () => {
      await expect(
        service.presignUploadUrl(SCHOOL_ID, { assetType: 'logo', contentType: 'image/svg+xml', contentLength: 100 }, mockContext),
      ).rejects.toThrow(UnsupportedMediaTypeException);
    });

    it('rejects a logo upload that exceeds the 2 MB size limit', async () => {
      await expect(
        service.presignUploadUrl(
          SCHOOL_ID,
          {
            assetType: 'logo',
            contentType: 'image/png',
            contentLength: 3 * 1024 * 1024, // 3 MB
          },
          mockContext,
        ),
      ).rejects.toThrow(PayloadTooLargeException);
    });

    it('returns 404 if the schoolId does not exist in the tenant partition', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(undefined);

      await expect(
        service.presignUploadUrl(
          SCHOOL_ID,
          { assetType: 'logo', contentType: 'image/png', contentLength: 100 },
          mockContext,
        ),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ============================================================
  // updateBranding
  // ============================================================
  describe('updateBranding', () => {
    beforeEach(() => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);
      mockDynamoDBClient.updateItem.mockResolvedValue(mockSchoolWithoutBranding);
    });

    it('mints a fresh brandingVersionId on every PATCH', async () => {
      const result = await service.updateBranding(
        SCHOOL_ID,
        { formalName: 'Updated Name' },
        mockContext,
      );

      expect(result.branding?.brandingVersionId).toBeDefined();
      expect(result.branding?.brandingVersionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    });

    it('rejects a PATCH where logoS3Key is not scoped to this tenant', async () => {
      await expect(
        service.updateBranding(
          SCHOOL_ID,
          {
            logoS3Key: 'tenants/SOME-OTHER-TENANT/schools/x/branding/logo/forged.png',
          },
          mockContext,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('emits an audit row after a successful PATCH', async () => {
      await service.updateBranding(
        SCHOOL_ID,
        { formalName: 'Audited Update' },
        mockContext,
      );

      expect(mockAuditedWrite.emit).toHaveBeenCalledWith(
        mockContext,
        expect.objectContaining({
          schoolId: SCHOOL_ID,
          targetEntity: 'SCHOOL',
          targetEntityId: SCHOOL_ID,
          action: 'update',
        }),
      );
    });

    it('returns signed GET URLs in the response after a successful PATCH (C.0-fu.2)', async () => {
      const result = await service.updateBranding(
        SCHOOL_ID,
        { logoS3Key: `${tenantKeyPrefix}/logo/new-uuid.png` },
        mockContext,
      );

      expect(result.urls?.logo).toMatch(/^https:\/\/s3-presigned-get\//);
      expect(mockS3Presigner.presignGet).toHaveBeenCalledWith(
        'mock-jwt-token',
        `${tenantKeyPrefix}/logo/new-uuid.png`,
      );
    });
  });

  // ============================================================
  // R4B-7 — GET /schools/:schoolId/logo
  // ============================================================
  describe('logo (R4B-7)', () => {
    const LOGO_UUID = '9b2f7a7e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
    const logoKey = `tenants/${TENANT_ID}/schools/${SCHOOL_ID}/branding/logo/${LOGO_UUID}.png`;

    it('versions the logo by the uuid in its stored key', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue({ ...mockSchoolWithoutBranding, branding: { logoS3Key: logoKey } });
      await expect(service.getLogoVersion(SCHOOL_ID, mockContext)).resolves.toEqual({ key: logoKey, version: LOGO_UUID });
    });

    it('404s a school with no uploaded logo', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);
      await expect(service.getLogoVersion(SCHOOL_ID, mockContext)).rejects.toThrow(NotFoundException);
    });

    it('reads the bytes with the caller token and keeps an allowlisted content type', async () => {
      mockObjectStorage.get.mockResolvedValue({ bytes: Buffer.from('png'), contentType: 'image/png' });
      const image = await service.getLogo(logoKey, LOGO_UUID, mockContext);
      expect(mockObjectStorage.get).toHaveBeenCalledWith('mock-jwt-token', logoKey);
      expect(image).toEqual({ bytes: Buffer.from('png'), contentType: 'image/png', version: LOGO_UUID });
    });

    it('falls back to the key extension when S3 reports no allowlisted type, and 404s a missing object', async () => {
      mockObjectStorage.get.mockResolvedValueOnce({ bytes: Buffer.from('x'), contentType: 'text/html' });
      await expect(service.getLogo(logoKey, LOGO_UUID, mockContext)).resolves.toMatchObject({ contentType: 'image/png' });
      mockObjectStorage.get.mockResolvedValueOnce(null);
      await expect(service.getLogo(logoKey, LOGO_UUID, mockContext)).rejects.toThrow(NotFoundException);
    });
  });
  // ============================================================
  describe('school paper (seal, signatories, Nepali letterhead)', () => {
    const sealKey = `${tenantKeyPrefix}/seal/5b0c4e1a-2b3c-4d5e-8f90-112233445566.png`;
    const examSignKey = `${tenantKeyPrefix}/signature/6c1d5f2b-3c4d-4e5f-9a01-223344556677.png`;
    const paper = {
      formalNameNe: 'सनसाइन निजी एकेडेमी',
      addressLinesNe: ['ललितपुर'],
      headerLines: [{ text: 'Estd. 2045 B.S.', textNe: 'स्थापना २०४५' }],
      sealS3Key: sealKey,
      signatories: [
        { id: 'principal', role: 'principal' as const, name: 'Hari Sharma' },
        { id: 'exam-controller', role: 'exam_controller' as const, nameNe: 'सीता थापा', signatureS3Key: examSignKey },
      ],
      footerText: 'Computer generated',
      typeface: 'serif' as const,
    };
    const flagOn = () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [tenantFlagKey('acadSchoolPaper', TENANT_ID)]: 'on' } });
    };
    afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

    it('refuses the new fields while acadSchoolPaper is off, before any read or write', async () => {
      await expect(service.updateBranding(SCHOOL_ID, { sealS3Key: sealKey }, mockContext)).rejects.toThrow(ForbiddenException);
      await expect(service.updateBranding(SCHOOL_ID, { typeface: 'serif' }, mockContext))
        .rejects.toMatchObject({ response: { errorCode: 'SCHOOL_PAPER_DISABLED' } });
      expect(mockDynamoDBClient.getItem).not.toHaveBeenCalled();
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('still saves the older fields while the flag is off', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);
      await expect(service.updateBranding(SCHOOL_ID, { tagline: 'Learn' }, mockContext)).resolves.toMatchObject({ branding: { tagline: 'Learn' } });
    });

    it('refuses a seal upload link while the flag is off, and gives one under the seal folder when on', async () => {
      const body = { assetType: 'seal' as const, contentType: 'image/png', contentLength: 2048 };
      await expect(service.presignUploadUrl(SCHOOL_ID, body, mockContext)).rejects.toThrow(ForbiddenException);
      flagOn();
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);
      const result = await service.presignUploadUrl(SCHOOL_ID, body, mockContext);
      expect(result.key.startsWith(`${tenantKeyPrefix}/seal/`)).toBe(true);
    });

    it('saves the school paper and returns seal and per-signatory signature links', async () => {
      flagOn();
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);
      const result = await service.updateBranding(SCHOOL_ID, paper, mockContext);
      expect(result.branding).toMatchObject(paper);
      expect(result.urls?.seal).toContain(sealKey);
      expect(result.urls?.signatories).toEqual({ 'exam-controller': expect.stringContaining(examSignKey) });
    });

    it('refuses a signatory signature from another tenant', async () => {
      flagOn();
      mockDynamoDBClient.getItem.mockResolvedValue(mockSchoolWithoutBranding);
      const forged = { signatories: [{ id: 'x', role: 'other' as const, signatureS3Key: 'tenants/other/schools/s/branding/signature/a.png' }] };
      await expect(service.updateBranding(SCHOOL_ID, forged, mockContext)).rejects.toThrow(/signatories\.x\.signatureS3Key/);
      expect(mockDynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('keeps the other links when one signature cannot be signed', async () => {
      mockDynamoDBClient.getItem.mockResolvedValue({ ...mockSchoolWithoutBranding, branding: paper });
      mockS3Presigner.presignGet.mockImplementation((_jwt: string, key: string) =>
        key === examSignKey ? Promise.reject(new Error('boom')) : Promise.resolve(`https://s/${key}`));
      const result = await service.getBranding(SCHOOL_ID, mockContext);
      expect(result.urls).toEqual({ seal: `https://s/${sealKey}` });
    });

    it('validates the request shape: unique signatory ids, id pattern, at most 3 header lines', () => {
      expect(updateBrandingRequestSchema.safeParse(paper).success).toBe(true);
      const twice = { signatories: [{ id: 'a', role: 'principal' }, { id: 'a', role: 'accountant' }] };
      expect(updateBrandingRequestSchema.safeParse(twice).success).toBe(false);
      expect(updateBrandingRequestSchema.safeParse({ signatories: [{ id: 'Exam Controller', role: 'other' }] }).success).toBe(false);
      const four = { headerLines: [1, 2, 3, 4].map((n) => ({ text: `line ${n}` })) };
      expect(updateBrandingRequestSchema.safeParse(four).success).toBe(false);
      expect(updateBrandingRequestSchema.safeParse({ typeface: 'comic' }).success).toBe(false);
    });
  });
});
