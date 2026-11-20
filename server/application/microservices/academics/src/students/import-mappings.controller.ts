import { Body, Controller, Get, Logger, Param, Put, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { saveImportMappingSchema, type ImportMappingListDto, type ImportMappingResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SaveImportMappingDtoZ } from '../common/dto/zod-dtos';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { ImportMappingsService } from './import-mappings';

/** ACAD-6.B08 (#1263.3) — saved import column mappings, per school and source. */
@Controller('academics/schools/:schoolId/import-mappings')
@UseGuards(JwtAuthGuard)
export class ImportMappingsController {
  private readonly logger = new Logger(ImportMappingsController.name);

  constructor(private readonly mappings: ImportMappingsService) {}

  /** GET /academics/schools/:schoolId/import-mappings */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async list(@Param('schoolId') schoolId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ImportMappingListDto> {
    this.logger.log(`GET /academics/schools/${schoolId}/import-mappings`);
    return this.mappings.list(schoolId, contextOf(tenant, req));
  }

  /** PUT /academics/schools/:schoolId/import-mappings/:source */
  @Put(':source')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  @StrictBody(saveImportMappingSchema, 'importMappings.save')
  async save(
    @Param('schoolId') schoolId: string,
    @Param('source') source: string,
    @Body() dto: SaveImportMappingDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ImportMappingResponseDto> {
    this.logger.log(`PUT /academics/schools/${schoolId}/import-mappings/${source}`);
    return this.mappings.save(schoolId, source, dto, contextOf(tenant, req));
  }
}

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
