import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { ApprovalsController } from './approvals.controller';
import { ApprovalsInboxService } from './approvals-inbox.service';
import { IdentityLeaveReader } from './identity-leave-reader';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [ApprovalsController],
  providers: [
    ApprovalsInboxService,
    IdentityLeaveReader,
    DynamoDBClientService,
    IdentityClientService,
    PermissionGuard,
    AcademicAggregatesStaffOnlyGuard,
  ],
})
export class ApprovalsModule {}
