import { BadRequestException, Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import type { DrawerClose } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { CloseDrawerDtoZ } from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { DrawerClosesService } from './drawer-closes.service';

/** #1504 — each cashier counts their own cash drawer at the end of a school day. */
@Controller('finance/schools/:schoolId/drawer-closes')
@UseGuards(JwtAuthGuard)
export class DrawerClosesController {
  constructor(private readonly drawerCloses: DrawerClosesService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async close(
    @Param('schoolId') schoolId: string,
    @Body() dto: CloseDrawerDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<DrawerClose> {
    return this.drawerCloses.close(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('day') day: string | undefined,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: DrawerClose[] }> {
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_DATE_RANGE, message: 'day (YYYY-MM-DD) is required' });
    }
    return this.drawerCloses.list(schoolId, day, buildRequestContext(tenant, req, schoolId));
  }
}
