/**
 * Grading Policy Controller
 *
 * REST endpoints for managing school-level grading policies.
 */

import { createGradingPolicySchema, updateGradingPolicySchema } from '@aibrains/shared-types';
import { StrictBody } from '../common/dto/strict-body';
import { CreateGradingPolicyDtoZ, UpdateGradingPolicyDtoZ } from '../common/dto/zod-dtos';
import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Logger,
} from '@nestjs/common';
import { Request } from 'express';
import { GradingPolicyService } from './grading-policy.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequestContext } from '../common/entities';
import { GradingPolicyResponseDto } from '../common/mappers/grading-policy.mapper';

@Controller('academics/grading-policies')
@UseGuards(JwtAuthGuard)
export class GradingPolicyController {
  private readonly logger = new Logger(GradingPolicyController.name);

  constructor(private readonly gradingPolicyService: GradingPolicyService) {}

  /**
   * Create a new grading policy
   * POST /academics/grading-policies
   */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'create' })
  @StrictBody(createGradingPolicySchema, 'gradingPolicies.create')
  async createGradingPolicy(
    @Body() dto: CreateGradingPolicyDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradingPolicyResponseDto> {
    this.logger.log(`POST /academics/grading-policies — bodyKeys=${Object.keys(dto ?? {}).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.gradingPolicyService.createGradingPolicy(dto, context);
  }

  /**
   * List grading policies for a school
   * GET /academics/grading-policies?schoolId=xxx
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async listGradingPolicies(
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradingPolicyResponseDto[]> {
    this.logger.log(`GET /academics/grading-policies — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.gradingPolicyService.listGradingPolicies(schoolId, context);
  }

  /**
   * Get a grading policy by ID
   * GET /academics/grading-policies/:id?schoolId=xxx
   */
  @Get(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async getGradingPolicy(
    @Param('id') policyId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradingPolicyResponseDto> {
    this.logger.log(`GET /academics/grading-policies/${policyId} — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.gradingPolicyService.getGradingPolicy(policyId, schoolId, context);
  }

  /**
   * Update a grading policy
   * PATCH /academics/grading-policies/:id?schoolId=xxx
   */
  @Patch(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  @StrictBody(updateGradingPolicySchema, 'gradingPolicies.update')
  async updateGradingPolicy(
    @Param('id') policyId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: UpdateGradingPolicyDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradingPolicyResponseDto> {
    this.logger.log(`PATCH /academics/grading-policies/${policyId} — schoolId=${schoolId} bodyKeys=${Object.keys(dto ?? {}).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.gradingPolicyService.updateGradingPolicy(policyId, schoolId, dto, context);
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}
