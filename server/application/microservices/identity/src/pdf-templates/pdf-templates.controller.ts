/**
 * PdfTemplatesController — Sprint C.1.3
 *
 * One read-only endpoint:
 *   GET /schools/:schoolId/pdf-templates/:docType/current
 *
 * Mounted under the existing `/schools` API GW prefix (covered by nginx
 * `^/schools` block — no new top-level prefix, so no nginx.template change).
 *
 * Three-way handoff per CLAUDE.md: controller + `server/lib/tenant-api-prod.json`
 * + nginx. Only the first two require edits for new paths under an
 * existing top-level prefix.
 *
 * Permission gate: `pdf-templates:view` via `PermissionGuard`. TenantAdmin
 * auto-bypasses at guard:50; Principal is granted the permission in
 * `DEFAULT_ROLE_PERMISSIONS` (this PR). The `:configure` action is
 * reserved for the C.2.x editor sprint (no controller method uses it yet,
 * but registering both keys here avoids a permission-registry follow-up).
 */

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { TenantCredentials, TenantContext } from '@app/auth';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequestContext } from '../common/entities/base.entity';
import { PdfTemplatesService } from './pdf-templates.service';
import {
  RestorePdfTemplateRequestDtoZ,
  SavePdfTemplateRequestDtoZ,
  type PdfTemplateCurrentResponse,
  type PdfTemplateVersionsResponse,
} from './pdf-templates.types';

@Controller('schools')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PdfTemplatesController {
  constructor(private readonly pdfTemplatesService: PdfTemplatesService) {}

  /**
   * Resolve the current template for (school, docType). When no operator
   * customization exists this returns the descriptor's archetype-aware
   * defaults from `@aibrains/pdf-renderer` (no DDB write — lazy-default).
   *
   * Response shape carries a `source: 'persisted' | 'default'` discriminator
   * so render endpoints can log which path served the template.
   */
  @Get(':schoolId/pdf-templates/:docType/current')
  @RequirePermission({ resource: 'pdf-templates', action: 'view', schoolIdParam: 'schoolId' })
  async getCurrentTemplate(
    @Param('schoolId') schoolId: string,
    @Param('docType') docType: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PdfTemplateCurrentResponse> {
    const context = this.buildContext(tenant, req);
    return this.pdfTemplatesService.getCurrentTemplate(schoolId, docType, context);
  }

  /**
   * #1858 B1 — save the school's own template for a document type as a new
   * version. 409 `PDF_TEMPLATE_VERSION_CONFLICT` when someone saved since
   * `expectedConfigVersion`; 403 `SCHOOL_PAPER_DISABLED` while the flag is off.
   */
  @Put(':schoolId/pdf-templates/:docType')
  @RequirePermission({ resource: 'pdf-templates', action: 'configure', schoolIdParam: 'schoolId' })
  async saveTemplate(
    @Param('schoolId') schoolId: string,
    @Param('docType') docType: string,
    @Body() body: SavePdfTemplateRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PdfTemplateCurrentResponse> {
    return this.pdfTemplatesService.saveTemplate(schoolId, docType, body, this.buildContext(tenant, req));
  }

  /** The saved versions of a document type's template, newest first (at most 50). */
  @Get(':schoolId/pdf-templates/:docType/versions')
  @RequirePermission({ resource: 'pdf-templates', action: 'view', schoolIdParam: 'schoolId' })
  async listVersions(
    @Param('schoolId') schoolId: string,
    @Param('docType') docType: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PdfTemplateVersionsResponse> {
    return this.pdfTemplatesService.listVersions(schoolId, docType, this.buildContext(tenant, req));
  }

  /** Make an earlier version current again, saved as a new version. */
  @Post(':schoolId/pdf-templates/:docType/versions/:configVersion/restore')
  @HttpCode(200)
  @RequirePermission({ resource: 'pdf-templates', action: 'configure', schoolIdParam: 'schoolId' })
  async restoreVersion(
    @Param('schoolId') schoolId: string,
    @Param('docType') docType: string,
    @Param('configVersion', ParseIntPipe) configVersion: number,
    @Body() body: RestorePdfTemplateRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PdfTemplateCurrentResponse> {
    return this.pdfTemplatesService.restoreVersion(schoolId, docType, configVersion, body, this.buildContext(tenant, req));
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: extractBearerToken(req.headers.authorization),
      username: tenant.username,
    };
  }
}

/**
 * Extract the bare JWT from an `Authorization` header.
 *
 * JwtAuthGuard already accepted the request (otherwise the controller is
 * never reached), but passport-jwt's bearer extractor is CASE-INSENSITIVE
 * and tolerates multiple whitespace characters, so a request like
 * `Authorization: bearer  <jwt>` (lowercase scheme + double space) would
 * pass the guard. The old `replace('Bearer ', '')` literal would then
 * leave the scheme prefix on the token, breaking the downstream
 * `TokenVendingMachine.assumeRole(jwtToken, ...)` call that signs an STS
 * request with the un-stripped token.
 *
 * The regex matches an optional leading whitespace run, the literal
 * `Bearer` (case-insensitive), and any amount of trailing whitespace
 * before the actual token — exactly the shapes passport-jwt accepts.
 * `.trim()` is a paranoid second cleanup; non-string headers (e.g. an
 * array if a downstream proxy duplicated the header) return empty so
 * the downstream caller sees a controlled "no token" rather than a
 * silently malformed value.
 */
function extractBearerToken(header: string | string[] | undefined): string {
  if (typeof header !== 'string') return '';
  return header.replace(/^\s*Bearer\s+/i, '').trim();
}
