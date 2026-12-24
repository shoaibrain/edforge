import { Controller, Get, Post, Body, Param, Query, UseGuards, Req, BadRequestException } from '@nestjs/common';
import { Request } from 'express';
import { CollectionNotesService } from './collection-notes.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { CreateCollectionNoteDtoZ } from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';
import type { CollectionNote } from '@aibrains/shared-types';
import type { CollectionNoteDto } from './promise-state';

@Controller('finance/schools/:schoolId/collection-notes')
@UseGuards(JwtAuthGuard)
export class CollectionNotesController {
  constructor(private readonly notes: CollectionNotesService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreateCollectionNoteDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<CollectionNote> {
    return this.notes.create(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('studentId') studentId: string,
    @Query('limit') limit: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: CollectionNoteDto[] }> {
    if (!studentId) throw new BadRequestException('studentId is required');
    return this.notes.list(schoolId, studentId, buildRequestContext(tenant, req, schoolId), limit ? parseInt(limit, 10) || 50 : 50);
  }
}
