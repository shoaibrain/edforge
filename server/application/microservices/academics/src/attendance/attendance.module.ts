/**
 * Attendance Module
 */

import { Module } from '@nestjs/common';
import { AttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { DataScopeService } from '../common/services/data-scope.service';
import { AttendancePolicyResolverService } from './attendance-policy-resolver.service';
import { StudentDayService } from './student-day.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { MonthlyReportService } from './monthly-report.service';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { PeopleTagsModule } from '../people-tags/people-tags.module';

@Module({
  imports: [AuthModule, HttpClientModule, PeopleTagsModule],
  controllers: [AttendanceController],
  providers: [AttendanceService, DynamoDBClientService, AcademicAuditService, AcademicsEventsService, IdentityClientService, TenantMetadataReaderService, AttendancePolicyResolverService, SchoolCalendarService, MonthlyReportService, StudentDayService, PermissionGuard, DataScopeService, AcademicAggregatesStaffOnlyGuard],
  exports: [AttendanceService],
})
export class AttendanceModule {}

