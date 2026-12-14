import { BadRequestException, Body, Controller, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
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

/** #1504 — `POST payments?action=drawer-close`: a cashier counts their own cash drawer at the end of a school day. */
@Controller('finance/schools/:schoolId/payments')
@UseGuards(JwtAuthGuard)
export class DrawerClosesController {
  constructor(private readonly drawerCloses: DrawerClosesService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async close(
    @Param('schoolId') schoolId: string,
    @Query('action') action: string | undefined,
    @Body() dto: CloseDrawerDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<DrawerClose> {
    if (action !== 'drawer-close') {
      throw new BadRequestException({ code: FinanceErrors.INVALID_ACTION, message: 'action=drawer-close is required' });
    }
    return this.drawerCloses.close(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }
}
