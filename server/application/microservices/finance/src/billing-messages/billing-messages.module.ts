import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { BillingMessagesController } from './billing-messages.controller';
import { BillingMessagesService } from './billing-messages.service';
import { BillingMessagesClient } from './billing-messages.client';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [BillingMessagesController],
  providers: [BillingMessagesService, BillingMessagesClient, DynamoDBClientService, IdentityClientService, PermissionGuard, FinanceStaffGuard],
})
export class BillingMessagesModule {}
