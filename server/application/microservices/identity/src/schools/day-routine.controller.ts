/**
 * Day Routine Controller (#1692)
 *
 * Routes: /schools/:schoolId/day-routines
 * GET ?date=YYYY-MM-DD[&gradeLevel=][&scope=] is the Today / portal read.
 */

import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, Req, HttpCode, HttpStatus } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { createDayRoutineSchema, updateDayRoutineSchema, dayRoutineListQuerySchema } from '@aibrains/shared-types';
import type { DayRoutineResponseDto, DayRoutineListResponseDto } from '@aibrains/shared-types';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequestContext } from '../common/entities';
import { DayRoutineService } from './day-routine.service';

export class CreateDayRoutineDtoZ extends createZodDto(createDayRoutineSchema) {}
export class UpdateDayRoutineDtoZ extends createZodDto(updateDayRoutineSchema) {}
export class DayRoutineListQueryDtoZ extends createZodDto(dayRoutineListQuerySchema) {}

@Controller('schools/:schoolId/day-routines')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DayRoutineController {
  constructor(private readonly routines: DayRoutineService) {}

  @Post()
  @RequirePermission({ resource: 'scheduling', action: 'create', schoolIdParam: 'schoolId' })
  create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreateDayRoutineDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<DayRoutineResponseDto> {
    return this.routines.create(schoolId, dto, this.buildContext(tenant, req));
  }

  @Get()
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId', alternatives: [{ resource: 'scheduling', action: 'view' }] })
  list(
    @Param('schoolId') schoolId: string,
    @Query() query: DayRoutineListQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<DayRoutineListResponseDto> {
    return this.routines.list(schoolId, query, this.buildContext(tenant, req));
  }

  @Get(':routineId')
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId', alternatives: [{ resource: 'scheduling', action: 'view' }] })
  get(
    @Param('schoolId') schoolId: string,
    @Param('routineId') routineId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<DayRoutineResponseDto> {
    return this.routines.get(schoolId, routineId, this.buildContext(tenant, req));
  }

  @Patch(':routineId')
  @RequirePermission({ resource: 'scheduling', action: 'edit', schoolIdParam: 'schoolId' })
  update(
    @Param('schoolId') schoolId: string,
    @Param('routineId') routineId: string,
    @Body() dto: UpdateDayRoutineDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<DayRoutineResponseDto> {
    return this.routines.update(schoolId, routineId, dto, this.buildContext(tenant, req));
  }

  @Delete(':routineId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission({ resource: 'scheduling', action: 'delete', schoolIdParam: 'schoolId' })
  remove(
    @Param('schoolId') schoolId: string,
    @Param('routineId') routineId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    return this.routines.remove(schoolId, routineId, this.buildContext(tenant, req));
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
