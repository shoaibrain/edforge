import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { FeeStructuresController } from './fee-structures.controller';
import { FeeStructuresService } from './fee-structures.service';
import { BillingMonthsController } from './billing-months.controller';
import { BillingMonthsService } from './billing-months.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { CounterMethodsEditorGuard } from '../payment-gateways/counter-methods-editor.guard';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [FeeStructuresController, BillingMonthsController],
  providers: [
    FeeStructuresService,
    DynamoDBClientService,
    FinanceEventsService,
    IdentityClientService,
    PermissionGuard,
    FinanceStaffGuard,
    BillingMonthsService,
    TenantSettingsService,
    CounterMethodsEditorGuard,
  ],
  exports: [FeeStructuresService],
})
export class FeeStructuresModule {}
