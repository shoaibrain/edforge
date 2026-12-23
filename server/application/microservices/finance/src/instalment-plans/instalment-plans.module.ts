import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { InstalmentPlansController } from './instalment-plans.controller';
import { InstalmentPlansService } from './instalment-plans.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceAuditService } from '../common/services/finance-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [InstalmentPlansController],
  providers: [InstalmentPlansService, DynamoDBClientService, IdentityClientService, FinanceAuditService, PermissionGuard, FinanceStaffGuard],
  exports: [InstalmentPlansService],
})
export class InstalmentPlansModule {}
