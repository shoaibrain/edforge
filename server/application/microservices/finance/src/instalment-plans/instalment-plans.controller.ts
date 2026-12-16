import { Controller, Get, Post, Body, Param, Query, UseGuards, Req, BadRequestException } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import { InstalmentPlansService } from './instalment-plans.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import { createInstalmentPlanSchema, type InstalmentPlanView } from '@aibrains/shared-types';

class CreateInstalmentPlanDtoZ extends createZodDto(createInstalmentPlanSchema) {}

@Controller('finance/schools/:schoolId/instalment-plans')
@UseGuards(JwtAuthGuard)
export class InstalmentPlansController {
  constructor(private readonly plans: InstalmentPlansService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreateInstalmentPlanDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<InstalmentPlanView> {
    return this.plans.create(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }

  @Post(':planId/cancel')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async cancel(
    @Param('schoolId') schoolId: string,
    @Param('planId') planId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<InstalmentPlanView> {
    return this.plans.cancel(schoolId, planId, buildRequestContext(tenant, req, schoolId));
  }

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('studentId') studentId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: InstalmentPlanView[] }> {
    if (!studentId) throw new BadRequestException('studentId is required');
    return this.plans.list(schoolId, studentId, buildRequestContext(tenant, req, schoolId));
  }
}
