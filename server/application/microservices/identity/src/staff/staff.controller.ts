/**
 * Staff Controller - Identity Service
 * 
 * REST API endpoints for staff management.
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
  Inject,
  forwardRef,
  NotFoundException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffService, staffEntityToDto } from './staff.service';
import { StaffAssignmentService } from './staff-assignment.service';
import { StaffEmploymentHistoryService } from './staff-employment-history.service';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { UsersService } from '../users/users.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { RequestContext } from '../common/entities/base.entity';
import {
  CreateStaffDtoZ,
  UpdateStaffDtoZ,
  UpdateEmploymentStatusDtoZ,
  StaffFilterDtoZ,
  CreateStaffAssignmentDtoZ,
  UpdateStaffAssignmentDtoZ,
  CreateStaffWithUserDtoZ,
} from '../common/dto/zod-dtos';
import type {
  StaffResponseDto,
  StaffDirectoryItemDto,
  StaffListResponseDto,
  StaffAssignmentResponseDto,
  StaffAssignmentListResponseDto,
  EmploymentHistoryListResponseDto,
  StaffWithUserResponseDto,
  StaffLifecycleResultDto,
} from '@aibrains/shared-types';
import { staffLifecycleQuerySchema } from '@aibrains/shared-types';

@Controller('staff')
@UseGuards(JwtAuthGuard)
export class StaffController {
  private readonly logger = new Logger(StaffController.name);

  constructor(
    private readonly staffService: StaffService,
    private readonly employmentHistoryService: StaffEmploymentHistoryService,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
    private readonly staffReadScope: StaffReadScopeService,
    private readonly lifecycle: StaffLifecycleService,
  ) {}

  // ============================================
  // Create Staff
  // ============================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createStaff(
    @Body() createDto: CreateStaffDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.staffService.createStaff(createDto, context);
  }

  // ============================================
  // Atomic Staff + User Creation
  // ============================================

  @Post('with-user')
  @HttpCode(HttpStatus.CREATED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createStaffWithUser(
    @Body() createDto: CreateStaffWithUserDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffWithUserResponseDto> {
    const context = this.buildContext(tenant, req);

    if (!createDto.createUserAccount) {
      // Just create staff without a user account
      const staff = await this.staffService.createStaff(createDto, context);
      return { staff, userCreated: false };
    }

    try {
      // Delegate to UsersService which handles Cognito + DynamoDB + Staff atomically
      const userResponse = await this.usersService.createUser(
        {
          email: createDto.email,
          firstName: createDto.firstName,
          lastName: createDto.lastSurname,
          globalRole: createDto.globalRole,
          temporaryPassword: createDto.temporaryPassword,
          schoolId: createDto.primarySchoolId,
          staffRole: createDto.role,
          departmentId: createDto.departmentId,
        },
        context
      );

      // Fetch the staff record that was auto-created
      const staffByEmail = await this.staffService.getStaffByEmail(createDto.email, context);

      if (staffByEmail) {
        return {
          staff: staffByEmail,
          userId: userResponse.userId,
          userCreated: true,
        };
      }

      // If staff wasn't auto-created (edge case), create it now linked to the user
      const staff = await this.staffService.createStaff(
        { ...createDto, userId: userResponse.userId },
        context
      );

      return {
        staff,
        userId: userResponse.userId,
        userCreated: true,
      };
    } catch (error: any) {
      this.logger.error(`Atomic staff+user creation failed: ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        `Failed to create staff with user account: ${error.message}`
      );
    }
  }

  // ============================================
  // List All Staff
  // ============================================

  @Get()
  @UseGuards(StaffReadGuard)
  async listStaff(
    @Query() filter: StaffFilterDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffListResponseDto> {
    const context = this.buildContext(tenant, req);
    const page = await this.staffService.listStaff(context, filter);
    return { ...page, items: (await this.staffReadScope.view(page.items, context)) as StaffListResponseDto['items'] };
  }

  // ============================================
  // Lookup Staff by Email (User-to-Staff bridge)
  // ============================================

  @Get('by-email')
  @UseGuards(StaffReadGuard)
  async getStaffByEmail(
    @Query('email') email: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffResponseDto | StaffDirectoryItemDto> {
    const context = this.buildContext(tenant, req);
    const staff = await this.staffService.getStaffByEmail(email, context);
    if (!staff) {
      throw new NotFoundException(`No staff member found with email: ${email}`);
    }
    return (await this.staffReadScope.view([staff], context))[0];
  }

  // ============================================
  // Search Staff (static route before :staffId)
  // ============================================

  @Get('search/:term')
  @UseGuards(StaffReadGuard)
  async searchStaff(
    @Param('term') term: string,
    @Query('limit') limit: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffListResponseDto> {
    const context = this.buildContext(tenant, req);
    const page = await this.staffService.searchStaff(term, context, limit ? parseInt(limit, 10) : 20);
    return { ...page, items: (await this.staffReadScope.view(page.items, context)) as StaffListResponseDto['items'] };
  }

  // ============================================
  // Get Staff by ID (parameterized — must be after static routes)
  // ============================================

  @Get(':staffId')
  @UseGuards(StaffReadGuard)
  async getStaff(
    @Param('staffId') staffId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffResponseDto | StaffDirectoryItemDto> {
    const context = this.buildContext(tenant, req);
    return (await this.staffReadScope.view([await this.staffService.getStaff(staffId, context)], context))[0];
  }

  // ============================================
  // Update Staff
  // ============================================

  @Patch(':staffId')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async updateStaff(
    @Param('staffId') staffId: string,
    @Body() updateDto: UpdateStaffDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.staffService.updateStaff(staffId, updateDto, context);
  }

  // ============================================
  // Update Employment Status
  // ============================================

  /**
   * The staff lifecycle command: `?dryRun=true` returns the effect plan of the
   * transition and writes nothing (CORE-6.B02); otherwise the transition runs
   * (CORE-6.B03) and the updated staff member is returned, or, dated after
   * today, it is scheduled and `{ outcome: 'scheduled', plan, scheduledId }`
   * is returned (CORE-6.B06).
   */
  @Patch(':staffId/employment-status')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async updateEmploymentStatus(
    @Param('staffId') staffId: string,
    @Body() statusDto: UpdateEmploymentStatusDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('dryRun') dryRun?: string,
  ): Promise<StaffResponseDto | StaffLifecycleResultDto> {
    const context = this.buildContext(tenant, req);
    if (staffLifecycleQuerySchema.parse({ dryRun }).dryRun) {
      return { outcome: 'planned', plan: await this.lifecycle.plan(staffId, statusDto, context) };
    }
    const result = await this.lifecycle.execute(staffId, statusDto, context);
    return result.outcome === 'applied'
      ? staffEntityToDto(result.staff)
      : { outcome: 'scheduled', plan: result.plan, scheduledId: result.scheduledId };
  }

  // ============================================
  // Get Employment History
  // ============================================

  @Get(':staffId/employment-history')
  @UseGuards(StaffReadGuard, StaffRecordScopeGuard)
  async getEmploymentHistory(
    @Param('staffId') staffId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EmploymentHistoryListResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.employmentHistoryService.listHistory(staffId, context);
  }

  // ============================================
  // Archive Staff (CORE-6.B08, POL-07)
  // ============================================

  /**
   * DELETE archives: employment must have ended (409 otherwise); with
   * `?terminate=true` the staff member is terminated today first. Nothing is
   * removed.
   */
  @Delete(':staffId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async deleteStaff(
    @Param('staffId') staffId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('terminate') terminate?: string,
  ): Promise<void> {
    const context = this.buildContext(tenant, req);
    await this.lifecycle.archive(staffId, context, { terminateFirst: terminate === 'true' });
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

// ============================================
// School-scoped Staff Controller
// ============================================

@Controller('schools/:schoolId/staff')
@UseGuards(JwtAuthGuard)
export class SchoolStaffController {
  constructor(
    private readonly staffService: StaffService,
    private readonly staffReadScope: StaffReadScopeService,
  ) {}

  // ============================================
  // Create Staff in School
  // ============================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createStaff(
    @Param('schoolId') schoolId: string,
    @Body() createDto: CreateStaffDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffResponseDto> {
    const context = this.buildContext(tenant, req);
    // Override primarySchoolId with path parameter
    const dto = { ...createDto, primarySchoolId: schoolId };
    return this.staffService.createStaff(dto, context);
  }

  // ============================================
  // List Staff in School
  // ============================================

  @Get()
  @UseGuards(StaffReadGuard)
  async listSchoolStaff(
    @Param('schoolId') schoolId: string,
    @Query() filter: StaffFilterDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffListResponseDto> {
    const context = this.buildContext(tenant, req);
    const page = await this.staffService.listStaffBySchool(schoolId, context, filter);
    return { ...page, items: (await this.staffReadScope.view(page.items, context)) as StaffListResponseDto['items'] };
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

// ============================================
// Staff Assignment Controller (first-class entities)
// ============================================

@Controller('staff/:staffId/assignments')
@UseGuards(JwtAuthGuard)
export class StaffAssignmentController {
  constructor(private readonly assignmentService: StaffAssignmentService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createAssignment(
    @Param('staffId') staffId: string,
    @Body() createDto: CreateStaffAssignmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffAssignmentResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.assignmentService.createAssignment(staffId, createDto, context);
  }

  @Get()
  @UseGuards(StaffReadGuard)
  async listAssignments(
    @Param('staffId') staffId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffAssignmentListResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.assignmentService.listAssignmentsForStaff(staffId, context);
  }

  @Get(':assignmentId')
  @UseGuards(StaffReadGuard)
  async getAssignment(
    @Param('staffId') staffId: string,
    @Param('assignmentId') assignmentId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffAssignmentResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.assignmentService.getAssignment(staffId, assignmentId, context);
  }

  @Patch(':assignmentId')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async updateAssignment(
    @Param('staffId') staffId: string,
    @Param('assignmentId') assignmentId: string,
    @Body() updateDto: UpdateStaffAssignmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffAssignmentResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.assignmentService.updateAssignment(staffId, assignmentId, updateDto, context);
  }

  @Delete(':assignmentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async endAssignment(
    @Param('staffId') staffId: string,
    @Param('assignmentId') assignmentId: string,
    @Query('endDate') endDate: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<void> {
    const context = this.buildContext(tenant, req);
    const effectiveEndDate = endDate || new Date().toISOString().split('T')[0];
    return this.assignmentService.endAssignment(staffId, assignmentId, effectiveEndDate, context);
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
