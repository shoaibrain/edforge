import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { MoneyRequestsController } from './money-requests.controller';
import { MoneyRequestsService } from './money-requests.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { CreditNotesModule } from '../credit-notes/credit-notes.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { PaymentsModule } from '../payments/payments.module';
import { InstalmentPlansModule } from '../instalment-plans/instalment-plans.module';
import { DiscountRulesModule } from '../discount-rules/discount-rules.module';

@Module({
  // Approving makes the change through each kind's own service.
  imports: [AuthModule, HttpClientModule, CreditNotesModule, InvoicesModule, PaymentsModule, InstalmentPlansModule, DiscountRulesModule],
  controllers: [MoneyRequestsController],
  providers: [MoneyRequestsService, DynamoDBClientService, IdentityClientService, PermissionGuard, FinanceStaffGuard],
  exports: [MoneyRequestsService],
})
export class MoneyRequestsModule {}
