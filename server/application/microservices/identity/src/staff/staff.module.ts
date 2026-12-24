/**
 * Staff Module - Identity Service
 *
 * Provides staff management functionality with Ed-Fi alignment.
 * Imports IemisModule (Sprint 4 S4.7) so StaffAssignmentService can emit
 * `staff.assignment.{created,edited,deleted}` IEMIS audit events.
 */

import { SignInGiverGuard } from '../common/guards/sign-in-giver.guard';
import { Module, forwardRef } from '@nestjs/common';
import { StaffService } from './staff.service';
import { StaffAssignmentService } from './staff-assignment.service';
import { StaffEmploymentHistoryService } from './staff-employment-history.service';
import { StaffLifecycleService } from './staff-lifecycle.service';
import { StaffAccountService } from './staff-account.service';
import { StaffAccessService } from './staff-access.service';
import { StaffNamesService } from './staff-names.service';
import { StaffController, SchoolStaffController, StaffAssignmentController } from './staff.controller';
import { SchoolSearchController } from './school-search.controller';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { IdempotencyService } from '../common/services/idempotency.service';
import { LoginReissueService } from '../users/login-reissue.service';
import { StaffAttendanceTodayService } from './staff-attendance-today.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { UsersModule } from '../users/users.module';
import { RolesModule } from '../roles/roles.module';
import { IdentityAnalyticsEventsModule } from '../common/services/identity-analytics-events.module';
import { IemisModule } from '../iemis/iemis.module';
import { LeaveModule } from '../leave/leave.module';

import { AcademicsSectionUsageReaderService } from '../common/services/academics-section-usage-reader.service';
import { StaffWriteScopeGuard } from '../common/guards/staff-write-scope.guard';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';

@Module({
  imports: [forwardRef(() => UsersModule), RolesModule, IdentityAnalyticsEventsModule, IemisModule, LeaveModule],
  controllers: [StaffController, SchoolStaffController, StaffAssignmentController, SchoolSearchController],
  providers: [StaffAttendanceTodayService, StaffService, StaffAssignmentService, StaffEmploymentHistoryService, StaffLifecycleService, AcademicsSectionUsageReaderService, StaffAccountService, StaffAccessService, StaffNamesService, LoginReissueService, IdempotencyService, DynamoDBClientService, IdentityEventsService, StaffReadGuard, StaffReadScopeService, StaffRecordScopeGuard, StaffWriteScopeGuard, SignInGiverGuard],
  exports: [StaffService, StaffAssignmentService, StaffEmploymentHistoryService],
})
export class StaffModule {}
