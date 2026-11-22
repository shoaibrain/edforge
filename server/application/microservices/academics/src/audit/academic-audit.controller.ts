import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import type { AcademicAuditListResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAuditQueryDtoZ } from '../common/dto/zod-dtos';
import { AcademicAuditReaderService } from './academic-audit-reader.service';

/** ACAD-10.B01 (#1266.3) — GET /academics/audit?schoolId=&entity=&id=&action=&from=&to=&limit=&cursor= */
@Controller('academics/audit')
@UseGuards(JwtAuthGuard)
export class AcademicAuditController {
  constructor(private readonly reader: AcademicAuditReaderService) {}

  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'reports', action: 'view' })
  list(@Query() query: AcademicAuditQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AcademicAuditListResponseDto> {
    return this.reader.list(query, {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    });
  }
}
