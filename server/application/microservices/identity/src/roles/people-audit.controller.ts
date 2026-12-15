import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { PeopleAuditListResponseDto } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { PeopleAuditQueryDtoZ } from '../common/dto/zod-dtos';
import { PeopleAuditReader } from './people-audit.reader';

/** CORE-4.B13 — GET /audit/people. Access is decided in PeopleAuditReader. */
@Controller('audit/people')
@UseGuards(JwtAuthGuard)
export class PeopleAuditController {
  constructor(private readonly reader: PeopleAuditReader) {}

  @Get()
  list(
    @Query() query: PeopleAuditQueryDtoZ,
    @Query('scope') scope: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleAuditListResponseDto> {
    if (scope !== undefined && scope !== 'mine') throw new BadRequestException({ code: 'UNSUPPORTED_SCOPE', message: 'scope must be mine' });
    return this.reader.list(query, {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    }, { mine: scope === 'mine' });
  }
}
