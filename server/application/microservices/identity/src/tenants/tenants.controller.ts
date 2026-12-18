/**
 * Tenants Controller for Identity Service
 */

import {
  BadRequestException,
  Controller,
  Get,
  Patch,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  ForbiddenException,
} from '@nestjs/common';
import { Request } from 'express';
import { TenantsService } from './tenants.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, PublicRoute } from '@app/auth';
import { UpdateTenantDtoZ, UpdateWorkspaceSettingsDtoZ } from '../common/dto/zod-dtos';
import type { TenantResponseDto, TenantLookupResponseDto, WorkspaceSettingsResponseDto } from '@aibrains/shared-types';
import { RequestContext } from '../common/entities';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';

@Controller('tenants')
export class TenantsController {
  constructor(private readonly tenantsService: TenantsService) {}

  /**
   * Lookup tenant by subdomain (public endpoint)
   * GET /tenants/lookup?subdomain=xxx
   */
  @PublicRoute()
  @Get('lookup')
  async lookupBySubdomain(
    @Query('subdomain') subdomain: unknown
  ): Promise<TenantLookupResponseDto> {
    if (typeof subdomain !== 'string' || !subdomain.trim()) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'subdomain is required' });
    }
    return this.tenantsService.lookupBySubdomain(subdomain);
  }

  /**
   * Get workspace settings for the current user's tenant (any authenticated user).
   * GET /tenants/my/settings
   *
   * Unlike the admin endpoint below, this does not require TenantAdmin role.
   * Used by MFEs (Finance, Academics, etc.) to resolve regional settings
   * (currency, calendar, locale) for display purposes.
   * `?include=switches` adds `featureSwitches`: each `acad*` switch on/off
   * for the caller's tenant (#2200 decision 5); academics' half is fail-soft.
   */
  @Get('my/settings')
  @UseGuards(JwtAuthGuard)
  async getMyWorkspaceSettings(
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('include') include?: string,
  ): Promise<WorkspaceSettingsResponseDto> {
    const context = this.buildContext(tenant, req);
    const includeSwitches = typeof include === 'string' && include.split(',').map((s) => s.trim()).includes('switches');
    return this.tenantsService.getMyWorkspaceSettings(tenant.tenantId, context, includeSwitches);
  }

  /**
   * Get workspace settings (admin)
   * GET /tenants/:tenantId/settings
   */
  @Get(':tenantId/settings')
  @UseGuards(JwtAuthGuard, GlobalRoleGuard)
  @RequireGlobalRole('TenantAdmin')
  async getWorkspaceSettings(
    @Param('tenantId') tenantId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<WorkspaceSettingsResponseDto> {
    this.assertOwnTenant(tenantId, tenant);
    const context = this.buildContext(tenant, req);
    return this.tenantsService.getWorkspaceSettings(tenantId, context);
  }

  /**
   * Confirm workspace settings (marks setup as complete)
   * PATCH /tenants/:tenantId/settings/confirm
   */
  @Patch(':tenantId/settings/confirm')
  @UseGuards(JwtAuthGuard, GlobalRoleGuard)
  @RequireGlobalRole('TenantAdmin')
  async confirmWorkspaceSettings(
    @Param('tenantId') tenantId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ confirmed: true; workspaceConfirmedAt: string }> {
    this.assertOwnTenant(tenantId, tenant);
    const context = this.buildContext(tenant, req);
    return this.tenantsService.confirmWorkspaceSettings(tenantId, context);
  }

  /**
   * Complete onboarding flow — sets onboardingCompletedAt timestamp.
   * POST /tenants/:tenantId/onboarding/complete
   */
  @Post(':tenantId/onboarding/complete')
  @UseGuards(JwtAuthGuard, GlobalRoleGuard)
  @RequireGlobalRole('TenantAdmin')
  async completeOnboarding(
    @Param('tenantId') tenantId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ completed: true; onboardingCompletedAt: string }> {
    this.assertOwnTenant(tenantId, tenant);
    const context = this.buildContext(tenant, req);
    return this.tenantsService.completeOnboarding(tenantId, context);
  }

  /**
   * Update workspace settings
   * PATCH /tenants/:tenantId/settings
   */
  @Patch(':tenantId/settings')
  @UseGuards(JwtAuthGuard, GlobalRoleGuard)
  @RequireGlobalRole('TenantAdmin')
  async updateWorkspaceSettings(
    @Param('tenantId') tenantId: string,
    @Body() updateDto: UpdateWorkspaceSettingsDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<WorkspaceSettingsResponseDto> {
    this.assertOwnTenant(tenantId, tenant);
    const context = this.buildContext(tenant, req);
    return this.tenantsService.updateWorkspaceSettings(tenantId, updateDto, context);
  }

  /**
   * Get tenant by ID
   * GET /tenants/:tenantId
   */
  @Get(':tenantId')
  @UseGuards(JwtAuthGuard)
  async getTenant(
    @Param('tenantId') tenantId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<TenantResponseDto> {
    this.assertOwnTenant(tenantId, tenant);
    const context = this.buildContext(tenant, req);
    return this.tenantsService.getTenant(tenantId, context);
  }

  /**
   * Update tenant
   * PATCH /tenants/:tenantId
   */
  @Patch(':tenantId')
  @UseGuards(JwtAuthGuard, GlobalRoleGuard)
  @RequireGlobalRole('TenantAdmin')
  async updateTenant(
    @Param('tenantId') tenantId: string,
    @Body() updateDto: UpdateTenantDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<TenantResponseDto> {
    this.assertOwnTenant(tenantId, tenant);
    const context = this.buildContext(tenant, req);
    return this.tenantsService.updateTenant(tenantId, updateDto, context);
  }

  /**
   * CORE-3.B11 (XM-06): every `:tenantId` route keyed its reads and writes on
   * the path tenant, so a caller (a TenantAdmin of one tenant on the
   * TenantAdmin routes; any user on GET /tenants/:tenantId) could name another
   * tenant. The tenant is the token's; a path that names another is 403.
   */
  private assertOwnTenant(pathTenantId: string, tenant: TenantContext): void {
    if (pathTenantId !== tenant.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_MISMATCH', message: 'The path tenant does not match the authenticated tenant' });
    }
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
