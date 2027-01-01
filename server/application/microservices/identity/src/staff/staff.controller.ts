/**
 * Staff Controller - Identity Service
 * 
 * REST API endpoints for staff management.
 */

import {
  Controller,
  Optional,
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
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Headers,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffService, staffEntityToDto } from './staff.service';
import { StaffAssignmentService } from './staff-assignment.service';
import { StaffEmploymentHistoryService } from './staff-employment-history.service';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { StaffAccountService } from './staff-account.service';
import { StaffAccessService } from './staff-access.service';
import { StaffNamesService, type StaffNamesResponseDto } from './staff-names.service';
import { LoginReissueService } from '../users/login-reissue.service';
import { IdempotencyConflictError, IdempotencyService } from '../common/services/idempotency.service';
import { staffSummary } from './staff-summary';
import { StaffAttendanceTodayService } from './staff-attendance-today.service';
import { LeaveService } from '../leave/leave.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { StaffRecordWrite, StaffWriteScopeGuard } from '../common/guards/staff-write-scope.guard';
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
  CreateStaffAccountDtoZ,
  StaffAccountPatchDtoZ,
  type ChangeLoginEmailDtoZ,
  type RebindStaffLoginDto,
  type RebindStaffLoginResultDto, UnlinkStaffLoginResultDto,
  StaffSummaryQueryDtoZ,
  StaffImportDtoZ,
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
  StaffAccountResultDto,
  LoginEmailChangeResultDto,
  StaffSummaryDto,
  StaffScheduledChangeResponseDto,
  StaffImportResultDto,
} from '@aibrains/shared-types';
import { staffLifecycleQuerySchema } from '@aibrains/shared-types';

@Controller('staff')
@UseGuards(JwtAuthGuard)
export class StaffController {
  constructor(
    private readonly staffService: StaffService,
    private readonly employmentHistoryService: StaffEmploymentHistoryService,
    private readonly staffReadScope: StaffReadScopeService,
    private readonly lifecycle: StaffLifecycleService,
    private readonly staffAccounts: StaffAccountService,
    private readonly access: StaffAccessService,
    private readonly idempotency: IdempotencyService,
    private readonly loginReissue: LoginReissueService,
    @Optional() private readonly staffToday?: StaffAttendanceTodayService,
    @Optional() private readonly leave?: LeaveService,
  ) {}

  // ============================================
  // Create Staff
  // ============================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(StaffWriteScopeGuard)
  @StaffRecordWrite()
  async createStaff(
    @Body() createDto: CreateStaffDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.staffService.createStaff(createDto, context);
  }

  /**
   * #1939 — import a school's staff from a spreadsheet, with a dry run.
   * POST /staff/import
   */
  @Post('import')
  @HttpCode(HttpStatus.OK)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async importStaff(
    @Body() dto: StaffImportDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffImportResultDto> {
    return this.staffService.importStaff(dto, this.buildContext(tenant, req));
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
      const staff = await this.staffService.createStaff(createDto, context);
      return { staff, userCreated: false };
    }
    return this.staffAccounts.createWithLogin(createDto, context);
  }

  /**
   * CORE-7.B02 (LC-08) — give an existing staff member a login: link the
   * tenant's user with the same email, or create and invite one.
   */
  @Post(':staffId/account')
  @HttpCode(HttpStatus.CREATED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createStaffAccount(
    @Param('staffId') staffId: string,
    @Body() dto: CreateStaffAccountDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffAccountResultDto> {
    return this.staffAccounts.giveLogin(staffId, dto, this.buildContext(tenant, req));
  }

  /**
   * `action: 'change_email'` moves the staff member's login, if nobody has
   * signed in with it yet, to a new sign-in email (a placeholder from an
   * import, a typo). The response names the user id the login has now. An
   * Idempotency-Key is required: a retry gets the first response instead of
   * a second change.
   */
  @Patch(':staffId/account')
  @HttpCode(HttpStatus.OK)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async changeStaffLoginEmail(
    @Param('staffId') staffId: string,
    @Body() dto: StaffAccountPatchDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<LoginEmailChangeResultDto | RebindStaffLoginResultDto | UnlinkStaffLoginResultDto> {
    const context = this.buildContext(tenant, req);
    if (dto.action === 'unlink') {
      return this.staffAccounts.unlinkLogin(staffId, { reason: dto.reason }, context);
    }
    if (dto.action === 'rebind_user') {
      return this.staffAccounts.rebindLogin(staffId, dto as RebindStaffLoginDto, context);
    }
    if (!idempotencyKey) throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'A login email change needs an Idempotency-Key header' });
    let key: string;
    try {
      key = this.idempotency.validateKey(idempotencyKey);
    } catch (err: unknown) {
      throw new BadRequestException({ code: 'INVALID_IDEMPOTENCY_KEY', message: (err as Error).message });
    }
    try {
      const { value } = await this.idempotency.runOnce(context, {
        idempotencyKey: key,
        requestSignature: `PATCH /staff/${staffId}/account`,
        requestBody: { staffId, ...dto },
        executor: () => this.loginReissue.changeStaffLoginEmail(staffId, dto as ChangeLoginEmailDtoZ, context),
      });
      return value;
    } catch (err: unknown) {
      if (err instanceof IdempotencyConflictError) throw new ConflictException({ code: err.errorCode, message: err.message });
      throw err;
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
    const page = await this.staffService.listStaff(context, filter, await this.staffReadScope.visibility(context));
    return { ...page, items: (await this.access.withAccess(await this.staffReadScope.view(page.items, context), context)) as StaffListResponseDto['items'] };
  }

  // ============================================
  // Lookup Staff by Email (User-to-Staff bridge)
  // ============================================

  /**
   * CORE-7.B05 (UX-01, UX-05, UX-10) — the directory KPIs for a school, over
   * the same population as the school's directory. Counts by employment
   * status are HR detail the directory projection leaves out (POL-03), so
   * only TenantAdmin and the school's Principal or VicePrincipal get them.
   * `leaveWaiting` is only for those who decide staff leave, so not the
   * VicePrincipal; it is left out when the read fails.
   */
  @Get('summary')
  @UseGuards(StaffReadGuard)
  async getStaffSummary(
    @Query() query: StaffSummaryQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffSummaryDto> {
    const context = this.buildContext(tenant, req);
    if (context.globalRole !== 'TenantAdmin' && !(await this.staffReadScope.leadSchools(context)).has(query.schoolId)) {
      throw new ForbiddenException({ code: 'STAFF_SUMMARY_RESTRICTED', message: 'The staff summary is for TenantAdmin and the school\'s Principal or VicePrincipal' });
    }
    const rows = await this.staffService.schoolStaff(query.schoolId, context);
    const access = await this.access.withAccess(rows.map((r) => ({ userId: r.staff.userId })), context);
    const summary = staffSummary(query.schoolId, rows.map((r, i) => ({ ...r.staff, assignment: r.assignment, accessStatus: access[i].accessStatus })));
    const onStaff = Object.values(summary.byAccessStatus).reduce((n, c) => n + c, 0);
    const [today, leaveWaiting] = await Promise.all([
      this.staffToday?.forSchool(query.schoolId, onStaff, context).catch(() => undefined),
      this.leaveWaiting(query.schoolId, context).catch(() => undefined),
    ]);
    return { ...summary, ...today, ...(leaveWaiting === undefined ? {} : { leaveWaiting }) };
  }

  /** The same people StaffWriteScopeGuard lets approve or reject a school's leave. */
  private async leaveWaiting(schoolId: string, context: RequestContext): Promise<number | undefined> {
    if (!this.leave) return undefined;
    if (context.globalRole !== 'TenantAdmin' && !(await this.staffReadScope.principalSchools(context)).has(schoolId)) return undefined;
    return this.leave.schoolLeaveWaiting(schoolId, context);
  }

  @Get('by-email')
  @UseGuards(StaffReadGuard)
  async getStaffByEmail(
    @Query('email') email: unknown,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffResponseDto | StaffDirectoryItemDto> {
    if (typeof email !== 'string' || !email.trim()) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'email is required' });
    }
    const context = this.buildContext(tenant, req);
    const staff = await this.staffService.getStaffByEmail(email, context);
    if (!staff) {
      throw new NotFoundException(`No staff member found with email: ${email}`);
    }
    const [visible] = await this.staffReadScope.view([staff], context);
    if (!visible) {
      throw new NotFoundException(`No staff member found with email: ${email}`);
    }
    return (await this.access.withAccess([visible], context))[0];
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
    const page = await this.staffService.searchStaff(term, context, limit ? parseInt(limit, 10) : 20, await this.staffReadScope.visibility(context));
    return { ...page, items: (await this.access.withAccess(await this.staffReadScope.view(page.items, context), context)) as StaffListResponseDto['items'] };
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
    const [item] = await this.staffReadScope.view([await this.staffService.getStaff(staffId, context)], context);
    if (!item) throw new NotFoundException('Staff member not found');
    return (await this.access.withAccess([item], context, { cognito: true }))[0];
  }

  // ============================================
  // Update Staff
  // ============================================

  @Patch(':staffId')
  @UseGuards(StaffWriteScopeGuard)
  @StaffRecordWrite()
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

  /**
   * #1555 — the pending future-dated change the PATCH above scheduled, `{ item: null }`
   * when none is pending. On this path rather than its own to stay inside the API GW
   * resource budget (quota L-01C8A9E0).
   */
  @Get(':staffId/employment-status')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async getScheduledChange(
    @Param('staffId') staffId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StaffScheduledChangeResponseDto> {
    return { item: await this.lifecycle.scheduledChange(staffId, this.buildContext(tenant, req)) };
  }

  /** #1555 — cancel the pending scheduled change before it runs. */
  @Delete(':staffId/employment-status')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async cancelScheduledChange(
    @Param('staffId') staffId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.lifecycle.cancelScheduledChange(staffId, this.buildContext(tenant, req));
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
   * `?terminate=true` the staff member is terminated today first (and
   * `?confirmOpenClasses=true` if they lead open classes). Nothing is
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
    @Query('confirmOpenClasses') confirmOpenClasses?: string,
  ): Promise<void> {
    const context = this.buildContext(tenant, req);
    await this.lifecycle.archive(staffId, context, { terminateFirst: terminate === 'true', confirmOpenClasses: confirmOpenClasses === 'true' });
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
    private readonly access: StaffAccessService,
    private readonly staffNames: StaffNamesService,
  ) {}

  // ============================================
  // Create Staff in School
  // ============================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(StaffWriteScopeGuard)
  @StaffRecordWrite()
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
    return { ...page, items: (await this.access.withAccess(await this.staffReadScope.view(page.items, context), context)) as StaffListResponseDto['items'] };
  }

  /**
   * GET /schools/:schoolId/staff/names?ids=a,b — name and role only, for up to
   * 50 named staff who are current staff at the school. Any active role at
   * the school may ask, families included; checked in StaffNamesService.
   */
  @Get('names')
  async staffNamesAtSchool(
    @Param('schoolId') schoolId: string,
    @Query('ids') ids: unknown,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StaffNamesResponseDto> {
    return this.staffNames.names(schoolId, ids, this.buildContext(tenant, req));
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
  constructor(
    private readonly assignmentService: StaffAssignmentService,
    private readonly staffService: StaffService,
    private readonly staffReadScope: StaffReadScopeService,
  ) {}

  /** A staff member's assignments are read only by someone who may see that staff member. */
  private async assertVisible(staffId: string, context: RequestContext): Promise<void> {
    const [visible] = await this.staffReadScope.view([await this.staffService.getStaff(staffId, context)], context);
    if (!visible) throw new NotFoundException('Staff member not found');
  }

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
    await this.assertVisible(staffId, context);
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
    await this.assertVisible(staffId, context);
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
    return this.assignmentService.endAssignment(staffId, assignmentId, endDate, context);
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
