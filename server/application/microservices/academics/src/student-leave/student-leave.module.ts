import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { StudentLeaveController, StudentLeaveQueueController } from './student-leave.controller';
import { StudentLeaveService } from './student-leave.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ChildTeachersService } from '../messaging/conversations/child-teachers.service';

/** #1778 — student leave requests. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [StudentLeaveController, StudentLeaveQueueController],
  providers: [StudentLeaveService, DynamoDBClientService, IdentityClientService, PermissionGuard, DataScopeService, AcademicAuditService, ChildTeachersService],
})
export class StudentLeaveModule {}
