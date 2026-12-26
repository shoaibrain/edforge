/**
 * BrandingController — Sprint C.0.7
 *
 * Three endpoints mounted under the existing `/schools` API GW prefix
 * (covered by nginx `^/schools` block — no new top-level prefix, so no
 * nginx.template change).
 *
 *   GET    /schools/:schoolId/branding                    → read
 *   POST   /schools/:schoolId/branding/assets/upload-url  → presigned PUT
 *   PATCH  /schools/:schoolId/branding                    → upsert
 *
 * All three routes must also be declared in `server/lib/tenant-api-prod.json`
 * (three-way handoff per CLAUDE.md). NestJS validates the path and the
 * Authorizer Lambda validates the token, but API GW will return 403 SigV4
 * on any path missing from the OpenAPI spec.
 */

import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { cachedImageHeaders, sendCachedImage } from '../common/utils/cached-image-response';
import { TenantCredentials, TenantContext } from '@app/auth';
import { internalApiKeys, matchesInternalApiKey } from '@app/common-utils';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequestContext } from '../common/entities/base.entity';
import { RolesService } from '../roles/roles.service';
import { BrandingService } from './branding.service';
import {
  BrandingResponse,
  PresignedUploadRequestDtoZ,
  PresignedUploadResponse,
  UpdateBrandingRequestDtoZ,
} from './branding.types';

/**
 * Sprint C.0-followup C.0-fu.1: switched from `@RequireGlobalRole('TenantAdmin')`
 * to `@RequirePermission` + `PermissionGuard`. The PermissionGuard auto-bypasses
 * TenantAdmin at guard:50, then delegates to RolesService for school-scoped
 * roles — so Principal (granted `branding:configure` via DEFAULT_ROLE_PERMISSIONS)
 * can now configure their own school's branding without an explicit `OR Principal`
 * composite decorator.
 */
@Controller('schools')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BrandingController {
  constructor(
    private readonly brandingService: BrandingService,
    private readonly rolesService: RolesService,
  ) {}

  /**
   * Open to every signed-in user, but the signature, seal and letterhead images
   * go only to whoever may configure this school's branding, and to our own
   * services, which print papers on a family's behalf with that family's token.
   */
  @Get(':schoolId/branding')
  async getBranding(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Headers('x-internal-api-key') internalKey?: string,
  ): Promise<BrandingResponse> {
    const context = this.buildContext(tenant, req);
    const paperAssets = await this.mayReadPaperAssets(schoolId, context, internalKey);
    return this.brandingService.getBranding(schoolId, context, { paperAssets });
  }

  private async mayReadPaperAssets(schoolId: string, context: RequestContext, internalKey?: string): Promise<boolean> {
    if (matchesInternalApiKey(internalKey, internalApiKeys())) return true;
    if (context.globalRole === 'TenantAdmin') return true;
    const check = await this.rolesService.checkPermission(
      { resource: 'branding', action: 'configure' as never, schoolId },
      context,
    );
    return check.allowed;
  }

  /**
   * R4B-7 — the logo's bytes at a URL that stays the same until the logo
   * changes: `?v=` naming the current version is cached for a year
   * (`private, immutable`); anything else revalidates against the ETag. Same
   * access as GET /branding. The client sends an `Accept` naming the image
   * type: API Gateway decodes the base64 body only then.
   */
  @Get(':schoolId/logo')
  async getLogo(
    @Param('schoolId') schoolId: string,
    @Query('v') v: unknown,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const context = this.buildContext(tenant, req);
    const requested = typeof v === 'string' ? v : undefined;
    const { key, version } = await this.brandingService.getLogoVersion(schoolId, context);
    const headers = cachedImageHeaders(version, requested);
    if (req.headers['if-none-match']?.split(',').some((t) => t.trim().replace(/^W\//, '') === headers.ETag)) {
      res.set(headers).status(304).end();
      return;
    }
    const image = await this.brandingService.getLogo(key, version, context);
    if (image.contentType === 'image/svg+xml') {
      res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
    sendCachedImage(req, res, image, requested);
  }

  /**
   * Mint a short-lived presigned PUT URL the browser can upload to
   * directly. The signed URL embeds tenant-scoped IAM credentials —
   * a forged path outside the caller's tenant prefix will be rejected
   * by S3 (defense-in-depth on top of server-side key construction).
   */
  @Post(':schoolId/branding/assets/upload-url')
  @HttpCode(200)
  @RequirePermission({ resource: 'branding', action: 'configure', schoolIdParam: 'schoolId' })
  async presignUploadUrl(
    @Param('schoolId') schoolId: string,
    @Body() body: PresignedUploadRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PresignedUploadResponse> {
    const context = this.buildContext(tenant, req);
    return this.brandingService.presignUploadUrl(schoolId, body, context);
  }

  @Patch(':schoolId/branding')
  @RequirePermission({ resource: 'branding', action: 'configure', schoolIdParam: 'schoolId' })
  async updateBranding(
    @Param('schoolId') schoolId: string,
    @Body() body: UpdateBrandingRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BrandingResponse> {
    const context = this.buildContext(tenant, req);
    return this.brandingService.updateBranding(schoolId, body, context);
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}
