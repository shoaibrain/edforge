import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { BilledTwiceDecisionsController } from './billed-twice-decisions.controller';
import { BilledTwiceDecisionsService } from './billed-twice-decisions.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceAuditService } from '../common/services/finance-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { MoneyRequestsModule } from '../money-requests/money-requests.module';
import { BilledTwiceReadGuard, BilledTwiceWriteGuard } from './billed-twice-role.guard';

@Module({
  imports: [AuthModule, HttpClientModule, MoneyRequestsModule],
  controllers: [BilledTwiceDecisionsController],
  providers: [
    BilledTwiceDecisionsService, DynamoDBClientService, IdentityClientService, FinanceAuditService,
    PermissionGuard, FinanceStaffGuard, BilledTwiceReadGuard, BilledTwiceWriteGuard,
  ],
})
export class BilledTwiceModule {}
