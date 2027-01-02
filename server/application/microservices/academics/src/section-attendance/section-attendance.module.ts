/**
 * Section Attendance Module (Ed-Fi: StudentSectionAttendanceEvent)
 */

import { Module } from '@nestjs/common';
import { SectionAttendanceController } from './section-attendance.controller';
import { SectionAttendanceService } from './section-attendance.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { SchoolAttendancDerivationService } from '../common/services/school-attendance-derivation.service';
import { AttendancePolicyResolverService } from '../attendance/attendance-policy-resolver.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AbsenceNoticeScheduler } from '../messaging/absence-notices/absence-notice-scheduler.service';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [SectionAttendanceController],
  providers: [
    SectionAttendanceService,
    DynamoDBClientService,
    AcademicsEventsService,
    IdentityClientService,
    PermissionGuard,
    SectionStaffAuthorityService,
    DataScopeService,
    SchoolAttendancDerivationService,
    AttendancePolicyResolverService,
    TenantMetadataReaderService,
    AcademicAuditService,
    AbsenceNoticeScheduler,
  ],
  exports: [SectionAttendanceService],
})
export class SectionAttendanceModule {}
