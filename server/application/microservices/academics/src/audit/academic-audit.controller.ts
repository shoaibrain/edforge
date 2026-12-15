import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import type { AcademicAuditListResponseDto } from '@aibrains/shared-types';
import { AcademicAuditQueryDtoZ } from '../common/dto/zod-dtos';
import { AcademicAuditAccessGuard } from './academic-audit-access.guard';
import { AcademicAuditReaderService } from './academic-audit-reader.service';

/** ACAD-10.B01 (#1266.3) — GET /academics/audit?schoolId=&entity=&id=&action=&from=&to=&limit=&cursor=&scope= */
@Controller('academics/audit')
@UseGuards(JwtAuthGuard)
export class AcademicAuditController {
  constructor(private readonly reader: AcademicAuditReaderService) {}

  @Get()
  @UseGuards(AcademicAuditAccessGuard)
  @RequirePermission({ resource: 'reports', action: 'view' })
  list(
    @Query() query: AcademicAuditQueryDtoZ,
    @Query('scope') scope: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AcademicAuditListResponseDto> {
    if (scope !== undefined && scope !== 'mine') {
      throw new BadRequestException({ code: 'UNSUPPORTED_SCOPE', message: 'scope must be mine' });
    }
    return this.reader.list(query, {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    }, { mine: scope === 'mine' });
  }
}
