/**
 * BrandingService — per-school branding read/update + presigned-upload.
 *
 * Tenant isolation:
 *   - All S3 keys are constructed server-side from `context.tenantId` (from
 *     the JWT — never trusted from request body).
 *   - The S3 presigner uses TVM-issued tenant-scoped credentials whose ABAC
 *     policy only permits writes under `tenants/${aws:PrincipalTag/tenant}/*`.
 *     A bug in this service that constructed the wrong key would be caught
 *     at the IAM layer (defense-in-depth).
 *
 * Backing store:
 *   - Branding is a sub-document on the existing `School` entity (no new
 *     entity type). PATCH issues a single `UpdateItem` with REMOVE for
 *     undefined fields + SET for present fields, then bumps `version` +
 *     `updatedAt` + `updatedBy`.
 */

import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { versionGuard, withGuard } from '@app/common-utils';
import { onRecordAsRead } from '../common/services/record-as-read';
import { v4 as uuid } from 'uuid';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { S3PresignerService } from '../common/services/s3-presigner.service';
import { TenantObjectStorageService } from '../common/services/tenant-object-storage.service';
import type { CachedImage } from '../common/utils/cached-image-response';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { School } from '../common/entities/school.entity';
import { computeFieldChanges } from '../common/entities/audit.entity';
import {
  ASSET_MAX_BYTES,
  ASSET_MIME_ALLOWLIST,
  BrandingAssetType,
  BrandingAssetUrls,
  BrandingResponse,
  PresignedUploadRequest,
  PresignedUploadResponse,
  UpdateBrandingRequest,
  extensionFor,
  logoVersionOf,
} from './branding.types';
import type { SchoolBrandingDto } from '@aibrains/shared-types';

const PRESIGN_PUT_EXPIRY_SECONDS = 300;

/** Branding fields that only `acadSchoolPaper` lets a school set. */
export const SCHOOL_PAPER_FIELDS = [
  'formalNameNe',
  'addressLinesNe',
  'taglineNe',
  'headerLines',
  'sealS3Key',
  'signatories',
  'footerText',
  'footerTextNe',
  'typeface',
] as const satisfies ReadonlyArray<keyof UpdateBrandingRequest>;
const LOGO_TYPE_BY_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml' };

/** Images that make a paper look signed and sealed, left out for everyone else. */
function withoutPaperAssets(branding: SchoolBrandingDto): SchoolBrandingDto {
  const rest = { ...branding };
  delete rest.principalSignatureS3Key;
  delete rest.sealS3Key;
  delete rest.letterheadBackgroundS3Key;
  if (rest.signatories) {
    rest.signatories = rest.signatories.map((signatory) => {
      const named = { ...signatory };
      delete named.signatureS3Key;
      return named;
    });
  }
  return rest;
}

@Injectable()
export class BrandingService {
  private readonly logger = new Logger(BrandingService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly s3Presigner: S3PresignerService,
    private readonly auditedWrite: AuditedWriteService,
    private readonly objectStorage: TenantObjectStorageService,
  ) {}

  // ============================================================
  // GET /schools/:schoolId/logo?v=
  // ============================================================
  /** R4B-7 — the school's current logo version, or 404 when it has no uploaded logo. */
  async getLogoVersion(schoolId: string, context: RequestContext): Promise<{ key: string; version: string }> {
    const school = await this.loadSchool(schoolId, context);
    const key = school.branding?.logoS3Key;
    if (!key) throw new NotFoundException({ code: 'SCHOOL_LOGO_NOT_FOUND', message: 'This school has no logo' });
    return { key, version: logoVersionOf(key) };
  }

  /** R4B-7 — the logo's bytes, read with the caller's tenant-vended credentials. 404 when the object is gone. */
  async getLogo(key: string, version: string, context: RequestContext): Promise<CachedImage> {
    const object = await this.objectStorage.get(context.jwtToken, key);
    if (!object) throw new NotFoundException({ code: 'SCHOOL_LOGO_NOT_FOUND', message: 'This school has no logo' });
    const contentType = object.contentType && ASSET_MIME_ALLOWLIST.logo.includes(object.contentType)
      ? object.contentType
      : LOGO_TYPE_BY_EXT[key.slice(key.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
    return { bytes: object.bytes, contentType, version };
  }

  // ============================================================
  // GET /schools/:schoolId/branding
  // ============================================================
  async getBranding(
    schoolId: string,
    context: RequestContext,
    { paperAssets = false }: { paperAssets?: boolean } = {},
  ): Promise<BrandingResponse> {
    const school = await this.loadSchool(schoolId, context);
    const stored = school.branding ?? null;
    const branding = stored && !paperAssets ? withoutPaperAssets(stored) : stored;
    // Sprint C.0-followup C.0-fu.2 — mint short-lived signed GET URLs for
    // each present asset so consumers don't need a second presign hop per
    // asset. Raw S3 keys stay on `branding` for backwards-compat. URLs use
    // S3PresignerService's DEFAULT_GET_EXPIRY_SECONDS (600s).
    const urls = branding ? await this.buildAssetUrls(branding, context) : undefined;
    return { branding, urls };
  }

  // ============================================================
  // POST /schools/:schoolId/branding/assets/upload-url
  // ============================================================
  async presignUploadUrl(
    schoolId: string,
    body: PresignedUploadRequest,
    context: RequestContext,
  ): Promise<PresignedUploadResponse> {
    const { assetType, contentType, contentLength } = body;

    if (assetType === 'seal') await this.assertSchoolPaperOn(context.tenantId);
    this.validateMime(assetType, contentType);
    this.validateSize(assetType, contentLength);
    // Existence check: 404 here means the schoolId doesn't exist in this
    // tenant. Cheap (1 GetItem on the same partition we'd PATCH later).
    await this.loadSchool(schoolId, context);

    const ext = extensionFor(contentType);
    if (!ext) {
      throw new UnsupportedMediaTypeException(
        `No file extension is registered for contentType=${contentType}`,
      );
    }

    const key =
      `tenants/${context.tenantId}` +
      `/schools/${schoolId}` +
      `/branding/${assetType}` +
      `/${uuid()}.${ext}`;

    const uploadUrl = await this.s3Presigner.presignPut(
      context.jwtToken,
      key,
      contentType,
      contentLength,
      PRESIGN_PUT_EXPIRY_SECONDS,
    );

    return { uploadUrl, key, expiresInSeconds: PRESIGN_PUT_EXPIRY_SECONDS };
  }

  // ============================================================
  // PATCH /schools/:schoolId/branding
  // ============================================================
  async updateBranding(
    schoolId: string,
    patch: UpdateBrandingRequest,
    context: RequestContext,
  ): Promise<BrandingResponse> {
    return onRecordAsRead(() => this.updateBrandingOnce(schoolId, patch, context));
  }

  private async updateBrandingOnce(
    schoolId: string,
    patch: UpdateBrandingRequest,
    context: RequestContext,
  ): Promise<BrandingResponse> {
    if (SCHOOL_PAPER_FIELDS.some((field) => patch[field] !== undefined)) {
      await this.assertSchoolPaperOn(context.tenantId);
    }
    const school = await this.loadSchool(schoolId, context);
    const before: SchoolBrandingDto = school.branding ?? {};

    // S3 keys submitted in this PATCH must already live under the caller's
    // tenant prefix — even though IAM enforces this for the upload, the
    // client could try to PATCH a forged key it didn't upload. Cheap to
    // re-validate here.
    this.assertS3KeysAreTenantScoped(patch, context.tenantId, schoolId);

    // Merge before-state + patch + bump brandingVersionId so render
    // endpoints can snapshot it on issued PDFs (R48-style template-version
    // freezing extended to branding).
    const merged: SchoolBrandingDto = {
      ...before,
      ...patch,
      brandingVersionId: uuid(),
    };

    const now = new Date().toISOString();
    const client = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );
    const guard = versionGuard(school);
    await this.dynamoDBClient.updateItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
      'SET #branding = :branding, #updatedAt = :updatedAt, #updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :one',
      {
        ':branding': merged,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':zero': 0,
        ':one': 1,
        ...guard.values,
      },
      withGuard('attribute_exists(entityKey)', guard),
      {
        '#branding': 'branding',
        '#updatedAt': 'updatedAt',
        '#updatedBy': 'updatedBy',
        '#version': 'version',
      },
    );

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'SCHOOL',
      targetEntityId: schoolId,
      action: 'update',
      changes: computeFieldChanges(
        before as Record<string, unknown>,
        merged as Record<string, unknown>,
      ),
    });

    // C.0-fu.2 — return signed URLs alongside the persisted shape so the
    // caller can immediately render the updated branding without re-GET.
    const urls = await this.buildAssetUrls(merged, context);
    return { branding: merged, urls };
  }

  // ============================================================
  // helpers
  // ============================================================

  private async loadSchool(
    schoolId: string,
    context: RequestContext,
  ): Promise<School> {
    const client = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );
    const school = await this.dynamoDBClient.getItem<School>(
      client,
      context.tenantId,
      EntityKeyBuilder.school(schoolId),
    );
    if (!school) {
      throw new NotFoundException(
        `School not found: schoolId=${schoolId} tenantId=${context.tenantId}`,
      );
    }
    return school;
  }

  private validateMime(assetType: BrandingAssetType, contentType: string): void {
    const allowed = ASSET_MIME_ALLOWLIST[assetType];
    if (!allowed.includes(contentType)) {
      throw new UnsupportedMediaTypeException(
        `contentType=${contentType} is not allowed for assetType=${assetType}. ` +
          `Allowed: ${allowed.join(', ')}`,
      );
    }
  }

  private validateSize(assetType: BrandingAssetType, contentLength: number): void {
    const max = ASSET_MAX_BYTES[assetType];
    if (contentLength > max) {
      throw new PayloadTooLargeException(
        `contentLength=${contentLength} exceeds max ${max} bytes for assetType=${assetType}`,
      );
    }
  }

  /**
   * Sprint C.0-followup C.0-fu.2 — mint signed GET URLs for the three
   * S3-backed branding assets that are present. Each URL has the
   * S3PresignerService default 10-min TTL. Returns `undefined` when
   * branding has no S3-backed asset set (no point including an empty
   * `urls: {}` in the response).
   *
   * **Graceful degradation (CodeRabbit catch on PR #195):** per-asset
   * presign failures (transient TVM/STS hiccup, S3 throttling, expired
   * token mid-request, etc.) are caught + logged + skipped. The branding
   * read/update succeeds with whatever URLs we managed to mint; the
   * frontend can re-fetch the missing URLs later. Without this, a single
   * transient S3 hiccup would 500 the whole GET /branding response.
   */
  private async buildAssetUrls(
    branding: SchoolBrandingDto,
    context: RequestContext,
  ): Promise<BrandingAssetUrls | undefined> {
    const urls: BrandingAssetUrls = {};
    await this.tryPresignTo(urls, 'logo', branding.logoS3Key, context);
    await this.tryPresignTo(urls, 'principalSignature', branding.principalSignatureS3Key, context);
    await this.tryPresignTo(urls, 'letterheadBackground', branding.letterheadBackgroundS3Key, context);
    await this.tryPresignTo(urls, 'seal', branding.sealS3Key, context);
    const signatureUrls: Record<string, string> = {};
    for (const signatory of branding.signatories ?? []) {
      if (!signatory.signatureS3Key) continue;
      const url = await this.tryPresign(`signatory:${signatory.id}`, signatory.signatureS3Key, context);
      if (url) signatureUrls[signatory.id] = url;
    }
    if (Object.keys(signatureUrls).length > 0) urls.signatories = signatureUrls;
    // Only return an object when at least one URL was minted — keeps the
    // response compact when branding has only non-S3 fields like
    // formalName/colorPalette, OR when every per-asset presign failed.
    return Object.keys(urls).length === 0 ? undefined : urls;
  }

  /**
   * Helper for {@link buildAssetUrls}. Best-effort presigns the GET URL for
   * one asset slot. Errors are caught + logged at WARN; the caller
   * continues with the rest of the asset slots. Truncates the key when
   * logging so a long key doesn't blow out CloudWatch line length budgets.
   */
  private async tryPresignTo(
    urls: BrandingAssetUrls,
    field: 'logo' | 'principalSignature' | 'letterheadBackground' | 'seal',
    key: string | undefined,
    context: RequestContext,
  ): Promise<void> {
    if (!key) return;
    const url = await this.tryPresign(field, key, context);
    if (url) urls[field] = url;
  }

  /**
   * Best-effort presign of one asset: a failure is logged at WARN and the
   * response goes on without that URL. The raw key stays on `branding` for a
   * later retry.
   */
  private async tryPresign(field: string, key: string, context: RequestContext): Promise<string | undefined> {
    try {
      return await this.s3Presigner.presignGet(context.jwtToken, key);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Failed to presign GET URL for branding asset ` +
          `(field=${field}, keyPrefix=${key.slice(0, 80)}…): ${message}`,
      );
      return undefined;
    }
  }

  private async assertSchoolPaperOn(tenantId: string): Promise<void> {
    if (await academicFlagOn('acadSchoolPaper', tenantId)) return;
    throw new ForbiddenException({
      errorCode: 'SCHOOL_PAPER_DISABLED',
      message: 'School paper settings (seal, signatories, Nepali letterhead, footer, typeface) are not switched on for this school yet.',
    });
  }

  private assertS3KeysAreTenantScoped(
    patch: UpdateBrandingRequest,
    tenantId: string,
    schoolId: string,
  ): void {
    const expectedPrefix = `tenants/${tenantId}/schools/${schoolId}/branding/`;
    const keys: Array<[string, string | undefined]> = [
      ['logoS3Key', patch.logoS3Key],
      ['principalSignatureS3Key', patch.principalSignatureS3Key],
      ['letterheadBackgroundS3Key', patch.letterheadBackgroundS3Key],
      ['sealS3Key', patch.sealS3Key],
      ...(patch.signatories ?? []).map(
        (s): [string, string | undefined] => [`signatories.${s.id}.signatureS3Key`, s.signatureS3Key],
      ),
    ];
    for (const [field, value] of keys) {
      if (typeof value === 'string' && !value.startsWith(expectedPrefix)) {
        throw new BadRequestException(
          `${field} is not scoped to this school's tenant. ` +
            `Expected prefix '${expectedPrefix}', got '${value.slice(0, 60)}…'`,
        );
      }
    }
  }
}
