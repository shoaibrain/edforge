/**
 * Schools Controller for Identity Service
 */

import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { schoolStatusFilterSchema } from '@aibrains/shared-types';
import { SchoolsService } from './schools.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import {
  CreateSchoolDtoZ,
  UpdateSchoolDtoZ,
  UpdateSchoolGradeLevelsDtoZ,
  CreateDepartmentDtoZ,
  UpdateDepartmentDtoZ,
  UpdateSchoolConfigDtoZ,
  TransitionSchoolStatusDtoZ,
} from '../common/dto/zod-dtos';
import type {
  SchoolResponseDto,
  SchoolListResponseDto,
  DepartmentResponseDto,
  DepartmentListResponseDto,
  SchoolConfigResponseDto,
  ActivationRequirementsResponse,
  SchoolPurgeResponseDto,
  SchoolStatusFilter,
} from '@aibrains/shared-types';
import { RequestContext } from '../common/entities';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { AllowArchivedSchool } from '../common/guards/school-archived';

/**
 * Sprint C Gap 2 — authorization model for school lifecycle:
 * - Reads (GET): open to any authenticated tenant member. Teachers/Principals/
 *   Students need school listings for navigation + role-assignment surfaces.
 * - Writes (POST/PATCH/DELETE): TenantAdmin only. School creation mints DDB
 *   rows, emits SchoolCreated to EventBridge (analytics fan-out), and carries
 *   operator-attributable audit entries — all tenant-level governance.
 * - Audit log (GET :id/audit-log): TenantAdmin only. Contains PII
 *   (changed-by userId/username + timestamps).
 * - Departments: TenantAdmin only in Sprint C; per-school scoped permissions
 *   (Principal-writes-own-school) deferred to Phase 2 RBAC review.
 *
 * GlobalRoleGuard is a no-op when @RequireGlobalRole is absent
 * (see global-role.guard.ts:28-31), so applying it at class level is safe
 * for the open GET endpoints.
 */
@Controller('schools')
@UseGuards(JwtAuthGuard, GlobalRoleGuard)
export class SchoolsController {
  constructor(private readonly schoolsService: SchoolsService) {}

  /**
   * Create a new school
   * POST /schools
   */
  @Post()
  @RequireGlobalRole('TenantAdmin')
  async createSchool(
    @Body() createDto: CreateSchoolDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<SchoolResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.createSchool(createDto, context);
  }

  /**
   * List all schools
   * GET /schools
   * Supports optional ?leaId= filter to list schools under a specific LEA
   * R4B-8: archived schools are left out unless `?status=` (one status or a
   * comma list) names them.
   */
  @Get()
  async listSchools(
    @Query('limit') limit: string,
    @Query('leaId') leaId: string,
    @Query('status') status: unknown,
    @Query('cursor') cursor: string,
    @Query('include') include: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<SchoolListResponseDto> {
    const context = this.buildContext(tenant, req);
    let statuses: SchoolStatusFilter | undefined;
    if (status !== undefined && status !== '') {
      const parsed = schoolStatusFilterSchema.safeParse(status);
      if (!parsed.success) {
        throw new BadRequestException({
          code: 'INVALID_SCHOOL_STATUS_FILTER',
          message: 'status must be one or more of active, inactive, setup, suspended, closed, archived, comma-separated',
        });
      }
      statuses = parsed.data;
    }
    const result = await this.schoolsService.listSchools(
      context,
      limit ? parseInt(limit, 10) : 50,
      leaId || undefined,
      statuses,
      { cursor: cursor || undefined, includeCurrentYear: (include ?? '').split(',').includes('currentYear') },
    );
    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  // ============================================
  // Audit Log Endpoint (before generic :schoolId routes)
  // ============================================

  /**
   * Get audit log for a school
   * GET /schools/:schoolId/audit-log
   *
   * TenantAdmin only — reveals PII (changed-by userId/username + timestamps)
   * and governance-override reasons that are not appropriate for
   * teacher/student visibility.
   */
  @Get(':schoolId/audit-log')
  @RequireGlobalRole('TenantAdmin')
  async getAuditLog(
    @Param('schoolId') schoolId: string,
    @Query('limit') limit: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('action') action: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ) {
    const context = this.buildContext(tenant, req);
    const result = await this.schoolsService.getAuditLog(
      schoolId,
      context,
      limit ? parseInt(limit, 10) : 50,
      startDate || undefined,
      endDate || undefined,
      action || undefined,
    );
    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  // ============================================
  // Configuration Endpoints (MUST be before generic :schoolId routes)
  // NestJS evaluates routes in definition order
  // ============================================

  /**
   * Get school configuration
   * GET /schools/:schoolId/configuration
   */
  @Get(':schoolId/configuration')
  async getConfiguration(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<SchoolConfigResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.getConfiguration(schoolId, context);
  }

  /**
   * Update school configuration
   * Patch /schools/:schoolId/configuration
   * TenantAdmin changes any field; the school's Principal only
   * `attendanceBacklogDays` (#1628 R4B-4, enforced in the service).
   */
  @Patch(':schoolId/configuration')
  async updateConfiguration(
    @Param('schoolId') schoolId: string,
    @Body() updateDto: UpdateSchoolConfigDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<SchoolConfigResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.updateConfiguration(schoolId, updateDto, context);
  }

  // ============================================
  // Department Endpoints (MUST be before generic :schoolId routes)
  // ============================================

  /**
   * Get department by ID
   * GET /schools/:schoolId/departments/:departmentId
   * NOTE: Must be before :schoolId/departments to match correctly
   */
  @Get(':schoolId/departments/:departmentId')
  async getDepartment(
    @Param('schoolId') schoolId: string,
    @Param('departmentId') departmentId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<DepartmentResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.getDepartment(schoolId, departmentId, context);
  }

  /**
   * List departments
   * GET /schools/:schoolId/departments
   */
  @Get(':schoolId/departments')
  async listDepartments(
    @Param('schoolId') schoolId: string,
    @Query('limit') limit: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<DepartmentListResponseDto> {
    const context = this.buildContext(tenant, req);
    const result = await this.schoolsService.listDepartments(
      schoolId,
      context,
      limit ? parseInt(limit, 10) : 50
    );
    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Create department
   * POST /schools/:schoolId/departments
   */
  @Post(':schoolId/departments')
  @RequireGlobalRole('TenantAdmin')
  async createDepartment(
    @Param('schoolId') schoolId: string,
    @Body() createDto: CreateDepartmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<DepartmentResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.createDepartment(schoolId, createDto, context);
  }

  /**
   * Update department
   * PATCH /schools/:schoolId/departments/:departmentId
   */
  @Patch(':schoolId/departments/:departmentId')
  @RequireGlobalRole('TenantAdmin')
  async updateDepartment(
    @Param('schoolId') schoolId: string,
    @Param('departmentId') departmentId: string,
    @Body() updateDto: UpdateDepartmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<DepartmentResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.updateDepartment(schoolId, departmentId, updateDto, context);
  }

  /**
   * Delete department
   * DELETE /schools/:schoolId/departments/:departmentId
   */
  @Delete(':schoolId/departments/:departmentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireGlobalRole('TenantAdmin')
  async deleteDepartment(
    @Param('schoolId') schoolId: string,
    @Param('departmentId') departmentId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<void> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.deleteDepartment(schoolId, departmentId, context);
  }

  // ============================================
  // Status Transition (MUST be before generic :schoolId routes)
  // ============================================

  /**
   * Transition school status
   * PATCH /schools/:schoolId/status
   */
  @Patch(':schoolId/status')
  @RequireGlobalRole('TenantAdmin')
  @AllowArchivedSchool()
  async transitionStatus(
    @Param('schoolId') schoolId: string,
    @Body() body: TransitionSchoolStatusDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<SchoolResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.transitionStatus(schoolId, body.status, context);
  }

  /**
   * S0.6 — Get archetype-aware activation requirements for a school.
   *
   * GET /schools/:schoolId/activation-requirements
   *
   * Returns the same checklist that the `transitionStatus` gate enforces.
   * Frontend `useSetupTasks` (S0.7) consumes this so the UI and the
   * backend can never disagree on what "setup complete" means. Open to
   * any authenticated user with school read access — viewing the gate
   * doesn't grant any mutation power.
   */
  @Get(':schoolId/activation-requirements')
  async getActivationRequirements(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ActivationRequirementsResponse> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.evaluateActivationRequirements(schoolId, context);
  }

  // ============================================
  // Generic School CRUD (MUST be after specific nested routes)
  // ============================================

  /**
   * Phase 1 — update the school's configured grade levels.
   * PATCH /schools/:schoolId/grade-levels
   *
   * Distinct from the generic PATCH /schools/:schoolId for three reasons:
   *   1. Gated on `gradelevels:edit` ABAC permission (Principal full,
   *      VP view+edit), NOT generic school update or TenantAdmin.
   *      PermissionGuard auto-bypasses TenantAdmin.
   *   2. Validates every code against the shared-types ORDERED_GRADES
   *      catalog (Zod refinement on UpdateSchoolGradeLevelsDtoZ).
   *   3. Emits a dedicated `SchoolGradeLevelsUpdated` event with the
   *      add/remove diff so academics + analytics + IEMIS reporting
   *      consumers can react.
   *
   * MUST be declared before the generic `:schoolId` GET/PATCH/DELETE
   * routes (NestJS evaluates top-to-bottom; `:schoolId/grade-levels`
   * would shadow as `:schoolId == 'grade-levels'` otherwise).
   */
  @Patch(':schoolId/grade-levels')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'gradelevels', action: 'edit', schoolIdParam: 'schoolId' })
  async updateGradeLevels(
    @Param('schoolId') schoolId: string,
    @Body() updateDto: UpdateSchoolGradeLevelsDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SchoolResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.updateGradeLevels(schoolId, updateDto, context);
  }

  /**
   * Get school by ID
   * GET /schools/:schoolId
   */
  @Get(':schoolId')
  async getSchool(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<SchoolResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.getSchool(schoolId, context);
  }

  /**
   * Update school
   * PATCH /schools/:schoolId
   */
  @Patch(':schoolId')
  @RequireGlobalRole('TenantAdmin')
  async updateSchool(
    @Param('schoolId') schoolId: string,
    @Body() updateDto: UpdateSchoolDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<SchoolResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.schoolsService.updateSchool(schoolId, updateDto, context);
  }

  /**
   * Delete school
   * DELETE /schools/:schoolId?dryRun=true|false
   *
   * R4B-8: a `setup` school answers 200 with the purge counts — a dry run
   * unless `dryRun=false`. Other statuses keep the old 204 behaviour, and
   * refuse `dryRun` (409 SCHOOL_PURGE_REQUIRES_SETUP).
   */
  @Delete(':schoolId')
  @RequireGlobalRole('TenantAdmin')
  async deleteSchool(
    @Param('schoolId') schoolId: string,
    @Query('dryRun') dryRun: unknown,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SchoolPurgeResponseDto | void> {
    const context = this.buildContext(tenant, req);
    let dryRunFlag: boolean | undefined;
    if (dryRun === 'true') dryRunFlag = true;
    else if (dryRun === 'false') dryRunFlag = false;
    else if (dryRun !== undefined) {
      throw new BadRequestException({ code: 'INVALID_DRY_RUN', message: 'dryRun must be true or false' });
    }
    const result = await this.schoolsService.deleteSchool(schoolId, context, dryRunFlag);
    res.status(result ? HttpStatus.OK : HttpStatus.NO_CONTENT);
    return result;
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
