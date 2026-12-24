import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import {
  approveMoneyRequestSchema,
  createMoneyRequestSchema,
  declineMoneyRequestSchema,
  type MoneyRequest,
} from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import { MoneyRequestsService } from './money-requests.service';

class CreateMoneyRequestDtoZ extends createZodDto(createMoneyRequestSchema) {}
class ApproveMoneyRequestDtoZ extends createZodDto(approveMoneyRequestSchema) {}
class DeclineMoneyRequestDtoZ extends createZodDto(declineMoneyRequestSchema) {}

/**
 * #2357 — requests for the principal: credit notes, invoice voids, payment
 * voids after the day's close and payment plans. Who may ask, approve and
 * decline is decided in the service from the roles held at the school.
 */
@Controller('finance/schools/:schoolId/money-requests')
@UseGuards(JwtAuthGuard, FinanceFlagGuard('finMoneyApprovals'))
export class MoneyRequestsController {
  constructor(private readonly requests: MoneyRequestsService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreateMoneyRequestDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<MoneyRequest> {
    return this.requests.create(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('status') status: string,
    @Query('kind') kind: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: MoneyRequest[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    return this.requests.list(schoolId, buildRequestContext(tenant, req, schoolId), {
      status,
      kind,
      limit: limit ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200) : 50,
      cursor,
    });
  }

  @Get(':id')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async get(
    @Param('schoolId') schoolId: string,
    @Param('id') id: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<MoneyRequest> {
    return this.requests.get(schoolId, id, buildRequestContext(tenant, req, schoolId));
  }

  @Post(':id/approve')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async approve(
    @Param('schoolId') schoolId: string,
    @Param('id') id: string,
    @Body() dto: ApproveMoneyRequestDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<MoneyRequest> {
    return this.requests.approve(schoolId, id, dto.notes, buildRequestContext(tenant, req, schoolId));
  }

  @Post(':id/decline')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async decline(
    @Param('schoolId') schoolId: string,
    @Param('id') id: string,
    @Body() dto: DeclineMoneyRequestDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<MoneyRequest> {
    return this.requests.decline(schoolId, id, dto.reason, buildRequestContext(tenant, req, schoolId));
  }

  @Post(':id/withdraw')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async withdraw(
    @Param('schoolId') schoolId: string,
    @Param('id') id: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<MoneyRequest> {
    return this.requests.withdraw(schoolId, id, buildRequestContext(tenant, req, schoolId));
  }
}
