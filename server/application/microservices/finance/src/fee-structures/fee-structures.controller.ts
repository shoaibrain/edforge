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
import { CopyFeeYearDtoZ, CreateFeeStructureDtoZ, FeeStructureImportDtoZ, UpdateFeeStructureDtoZ } from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';
import { ZodValidationPipe } from 'nestjs-zod';
import type { FeeStructure, FeeStructureImportResultDto, FeeStructureUsageResponse } from '@aibrains/shared-types';

function validateBody<T>(body: unknown, metatype: new () => T): T {
  return new ZodValidationPipe().transform(body, { type: 'body', metatype }) as T;
}

@Controller('finance/schools/:schoolId/fee-structures')
@UseGuards(JwtAuthGuard)
export class FeeStructuresController {
  constructor(private readonly feeStructuresService: FeeStructuresService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async create(
    @Param('schoolId') schoolId: string,
    @Query('action') action: string | undefined,
    @Body() body: unknown,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<FeeStructure | FeeStructureImportResultDto | Awaited<ReturnType<FeeStructuresService['copyYear']>>> {
    const context = buildRequestContext(tenant, req, schoolId);
    if (action === 'copy-year') {
      const dto = validateBody<CopyFeeYearDtoZ>(body, CopyFeeYearDtoZ);
      return this.feeStructuresService.copyYear(schoolId, dto, context);
    }
    if (action === 'import') {
      const dto = validateBody<FeeStructureImportDtoZ>(body, FeeStructureImportDtoZ);
      return this.feeStructuresService.importFees(schoolId, dto, context);
    }
    if (action) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_ACTION, message: `Unknown action ${action}` });
    }
    const dto = validateBody<CreateFeeStructureDtoZ>(body, CreateFeeStructureDtoZ);
    return this.feeStructuresService.create(schoolId, dto, context);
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
