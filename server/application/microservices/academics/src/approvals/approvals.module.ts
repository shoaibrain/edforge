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
import { FinanceApprovalsReader } from './finance-approvals-reader';
import { ApprovalsNudgesService } from './approvals-nudges.service';
import { MarksLeftService } from '../dashboard/marks-left.service';
import { MessagingModule } from '../messaging/messaging.module';
import { AttendanceModule } from '../attendance/attendance.module';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { StudentLeaveService } from '../student-leave/student-leave.service';
import { ChildTeachersService } from '../messaging/conversations/child-teachers.service';
import { GuardianFormsService } from '../guardian-forms/guardian-forms.service';

@Module({
  imports: [AuthModule, HttpClientModule, MessagingModule, AttendanceModule],
  controllers: [ApprovalsController],
  providers: [
    ApprovalsInboxService,
    IdentityLeaveReader,
    FinanceApprovalsReader,
    ApprovalsNudgesService,
    MarksLeftService,
    DataScopeService,
    AcademicAuditService,
    StudentLeaveService,
    ChildTeachersService,
    GuardianFormsService,
    DynamoDBClientService,
    IdentityClientService,
    PermissionGuard,
    AcademicAggregatesStaffOnlyGuard,
  ],
})
export class ApprovalsModule {}
