import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [DashboardController],
  providers: [
    DashboardService,
    DynamoDBClientService,
    IdentityClientService,
    TenantSettingsService,
    PermissionGuard,
    FinanceStaffGuard,
  ],
  exports: [DashboardService],
})
export class DashboardModule {}
