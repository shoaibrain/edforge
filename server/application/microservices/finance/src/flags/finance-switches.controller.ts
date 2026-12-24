import { Controller, Get, Header, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, type TenantContext } from '@app/auth';
import { buildRequestContext } from '../common/entities/base.entity';
import { FinanceSwitchesService, type MyFinanceSwitches } from './finance-switches.service';

/**
 * GET /finance/flags/my?schoolId= — the caller's tenant's exposed finance
 * switches as on/off, mirroring GET /academics/flags/my. The tenant comes
 * from the verified token; `schoolId` only decides whether the caller is
 * staff there. Not itself behind a switch: it is the switch surface.
 */
@Controller('finance/flags')
@UseGuards(JwtAuthGuard)
export class FinanceSwitchesController {
  constructor(private readonly switches: FinanceSwitchesService) {}

  @Get('my')
  @Header('Cache-Control', 'private, no-store')
  async mine(
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('schoolId') schoolId?: string,
  ): Promise<MyFinanceSwitches> {
    await this.switches.assertStaffReader(schoolId, buildRequestContext(tenant, req, schoolId));
    return this.switches.switchesFor(tenant.tenantId);
  }
}
