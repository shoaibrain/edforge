import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { OverviewListsService } from './overview-lists.service';
import { StudentAccountsModule } from '../student-accounts/student-accounts.module';
import { PaymentsModule } from '../payments/payments.module';
import { PaymentsSummaryService } from '../payments/payments-summary.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

@Module({
  imports: [AuthModule, HttpClientModule, StudentAccountsModule, PaymentsModule],
  controllers: [DashboardController],
  providers: [
    DashboardService,
    OverviewListsService,
    PaymentsSummaryService,
    DynamoDBClientService,
    IdentityClientService,
    TenantSettingsService,
    PermissionGuard,
    FinanceStaffGuard,
  ],
  exports: [DashboardService],
})
export class DashboardModule {}
