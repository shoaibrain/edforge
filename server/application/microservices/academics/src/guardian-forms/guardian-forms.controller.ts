import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createGuardianFormSchema,
  submitGuardianFormResponseSchema,
  updateGuardianFormSchema,
  type GuardianFormListDto,
  type GuardianFormRemindResultDto,
  type GuardianFormResponseDto,
  type GuardianFormResponsesListDto,
  type GuardianFormStudentResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import {
  CreateGuardianFormDtoZ,
  GuardianFormListQueryDtoZ,
  GuardianFormResponsesQueryDtoZ,
  GuardianFormSchoolQueryDtoZ,
  SubmitGuardianFormResponseDtoZ,
  UpdateGuardianFormDtoZ,
} from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { GuardianFormsService } from './guardian-forms.service';
import { GuardianFormRemindService } from './guardian-form-remind.service';

function contextOf(tenant: TenantContext, req: Request): RequestContext {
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

/**
 * #1778 — guardian forms. Every route needs `students:view`, which staff,
 * guardians and students hold; the service then decides by role.
 */
@Controller('academics/forms')
@UseGuards(JwtAuthGuard)
export class GuardianFormsController {
  constructor(private readonly forms: GuardianFormsService, private readonly reminders: GuardianFormRemindService) {}

  /** GET /academics/forms?schoolId=&from= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(@Query() q: GuardianFormListQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GuardianFormListDto> {
    return this.forms.list(q, contextOf(tenant, req));
  }

  /** POST /academics/forms?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(createGuardianFormSchema, 'forms.create')
  async create(@Query() q: GuardianFormSchoolQueryDtoZ, @Body() dto: CreateGuardianFormDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GuardianFormResponseDto> {
    return this.forms.create(q.schoolId, dto, contextOf(tenant, req));
  }

  /** GET /academics/forms/:formId?schoolId= */
  @Get(':formId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async get(@Param('formId') formId: string, @Query() q: GuardianFormSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GuardianFormResponseDto> {
    return this.forms.get(q.schoolId, formId, contextOf(tenant, req));
  }

  /** PATCH /academics/forms/:formId?schoolId= — edit, publish or close. */
  @Patch(':formId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(updateGuardianFormSchema, 'forms.update')
  async update(@Param('formId') formId: string, @Query() q: GuardianFormSchoolQueryDtoZ, @Body() dto: UpdateGuardianFormDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GuardianFormResponseDto> {
    return this.forms.update(q.schoolId, formId, dto, contextOf(tenant, req));
  }

  /** GET /academics/forms/:formId/responses?schoolId=&state=answered|missing&limit=&cursor= */
  @Get(':formId/responses')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async listResponses(@Param('formId') formId: string, @Query() q: GuardianFormResponsesQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GuardianFormResponsesListDto> {
    return this.forms.listResponses(q.schoolId, formId, q, contextOf(tenant, req));
  }

  /** POST /academics/forms/:formId/remind?schoolId= — #2421: remind the guardians who have not answered, once a school day each. */
  @Post(':formId/remind')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async remind(@Param('formId') formId: string, @Query() q: GuardianFormSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GuardianFormRemindResultDto> {
    return this.reminders.remind(q.schoolId, formId, contextOf(tenant, req));
  }

  /** GET /academics/forms/:formId/responses/:studentId?schoolId= */
  @Get(':formId/responses/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async getResponse(@Param('formId') formId: string, @Param('studentId') studentId: string, @Query() q: GuardianFormSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GuardianFormStudentResponseDto> {
    return this.forms.getResponse(q.schoolId, formId, studentId, contextOf(tenant, req));
  }

  /** PUT /academics/forms/:formId/responses/:studentId?schoolId= — a guardian answers for their child. */
  @Put(':formId/responses/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(submitGuardianFormResponseSchema, 'forms.responses.submit')
  async submit(
    @Param('formId') formId: string,
    @Param('studentId') studentId: string,
    @Query() q: GuardianFormSchoolQueryDtoZ,
    @Body() dto: SubmitGuardianFormResponseDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GuardianFormStudentResponseDto> {
    return this.forms.submit(q.schoolId, formId, studentId, dto, contextOf(tenant, req));
  }
}
