import {
  BadRequestException,
  Controller,
  Get, Post, Patch, Delete,
  Body, Param, Query,
  UseGuards, Req,
  HttpCode, HttpStatus,
} from '@nestjs/common';
import { Request } from 'express';
import { FeeStructuresService } from './fee-structures.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission, type TenantContext } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceErrors } from '../common/errors/finance-errors';
import { CopyFeeYearDtoZ, CreateFeeStructureDtoZ, UpdateFeeStructureDtoZ } from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';
import type { FeeStructure, FeeStructureUsageResponse } from '@aibrains/shared-types';

@Controller('finance/schools/:schoolId/fee-structures')
@UseGuards(JwtAuthGuard)
export class FeeStructuresController {
  constructor(private readonly feeStructuresService: FeeStructuresService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreateFeeStructureDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<FeeStructure> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeStructuresService.create(schoolId, dto, context);
  }

  @Post('copy-year')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async copyYear(
    @Param('schoolId') schoolId: string,
    @Body() dto: CopyFeeYearDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ) {
    return this.feeStructuresService.copyYear(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }

  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('feeType') feeType: string,
    @Query('academicYear') academicYear: string,
    @Query('isActive') isActive: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: FeeStructure[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeStructuresService.list(schoolId, context, {
      feeType,
      academicYear,
      isActive: isActive === 'true' ? true : isActive === 'false' ? false : undefined,
      limit: limit ? parseInt(limit, 10) : 50,
      cursor,
    });
  }

  @Get('usage')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async usage(
    @Param('schoolId') schoolId: string,
    @Query('academicYear') academicYear: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    /** Absent: fee usage. `duplicates`: children billed twice for one fee (#1508). `cleanup`: catalog clean-up report (#1517). */
    @Query('view') view?: string,
  ): Promise<FeeStructureUsageResponse | object> {
    const context = buildRequestContext(tenant, req, schoolId);
    if (view === 'duplicates') return this.feeStructuresService.possibleDuplicates(schoolId, { academicYear, academicYearId }, context);
    if (view === 'cleanup') return this.feeStructuresService.cleanupReport(schoolId, { academicYear, academicYearId }, context);
    if (view) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_VIEW, message: `Unknown view "${view}"; expected "duplicates" or "cleanup".` });
    }
    return this.feeStructuresService.usage(schoolId, { academicYear, academicYearId }, context);
  }

  @Get(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async get(
    @Param('schoolId') schoolId: string,
    @Param('id') feeStructureId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<FeeStructure> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeStructuresService.get(schoolId, feeStructureId, context);
  }

  @Get(':id/versions')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getVersionHistory(
    @Param('schoolId') schoolId: string,
    @Param('id') feeStructureId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: FeeStructure[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    const items = await this.feeStructuresService.getVersionHistory(schoolId, feeStructureId, context);
    return { items };
  }

  @Get(':id/overrides')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getOverrides(
    @Param('schoolId') schoolId: string,
    @Param('id') feeStructureId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: FeeStructure[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    const items = await this.feeStructuresService.getOverrides(schoolId, feeStructureId, context);
    return { items };
  }

  @Patch(':id')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async update(
    @Param('schoolId') schoolId: string,
    @Param('id') feeStructureId: string,
    @Body() dto: UpdateFeeStructureDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<FeeStructure> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeStructuresService.update(schoolId, feeStructureId, dto, context);
  }

  @Delete(':id')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'delete', schoolIdParam: 'schoolId' })
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(
    @Param('schoolId') schoolId: string,
    @Param('id') feeStructureId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<void> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeStructuresService.delete(schoolId, feeStructureId, context);
  }
}
