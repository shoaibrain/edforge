/**
 * #1981 sibling — school data export, TenantAdmin only.
 *   POST /data-exports         → 202 { requestId, state: 'requested' } | 429 DATA_EXPORT_RATE_LIMITED
 *   GET  /data-exports/latest  → 200 DataExportView
 * Routes: tenant-api-prod.json + route-map.json (`data-exports` → identityFn).
 */
import { Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { DataExportsService, type DataExportCaller, type DataExportView } from './data-exports.service';

@Controller('data-exports')
@UseGuards(JwtAuthGuard)
export class DataExportsController {
  constructor(private readonly svc: DataExportsService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  request(@TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ requestId: string; state: 'requested' }> {
    return this.svc.request(caller(tenant, req));
  }

  @Get('latest')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  latest(@TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<DataExportView> {
    return this.svc.latest(caller(tenant, req));
  }
}

function caller(tenant: TenantContext, req: Request): DataExportCaller {
  return { tenantId: tenant.tenantId, userId: tenant.userId, jwtToken: (req.headers.authorization || '').replace(/^Bearer\s+/i, '') };
}
