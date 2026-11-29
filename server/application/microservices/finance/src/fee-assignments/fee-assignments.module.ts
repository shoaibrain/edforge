import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { FeeAssignmentsController, StudentFeeAssignmentsController } from './fee-assignments.controller';
import { FeeAssignmentsService } from './fee-assignments.service';
import { FeeAssignmentResolver } from './fee-assignment.resolver';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [FeeAssignmentsController, StudentFeeAssignmentsController],
  providers: [
    FeeAssignmentsService,
    FeeAssignmentResolver,
    DynamoDBClientService,
    IdentityClientService,
    PermissionGuard,
    FinanceStaffGuard,
  ],
})
export class FeeAssignmentsModule {}
