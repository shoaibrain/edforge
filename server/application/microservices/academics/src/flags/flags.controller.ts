import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import { FeatureSwitchesService, type MyFeatureSwitches } from './flags.service';

/**
 * #2200 (decision 5) — GET /academics/flags/my: the caller's tenant's
 * academics feature switches as on/off. Any signed-in member of the tenant
 * may read it (the switches only say which screens exist); identity merges it
 * into GET /tenants/my/settings?include=switches. Not itself behind a flag:
 * it is the flag surface.
 */
@Controller('academics/flags')
@UseGuards(JwtAuthGuard)
export class FeatureSwitchesController {
  constructor(private readonly switches: FeatureSwitchesService) {}

  @Get('my')
  @Header('Cache-Control', 'private, no-store')
  mine(@TenantCredentials() tenant: TenantContext): Promise<MyFeatureSwitches> {
    return this.switches.switchesFor(tenant.tenantId);
  }
}
