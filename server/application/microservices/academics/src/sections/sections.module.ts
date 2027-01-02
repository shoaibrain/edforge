/**
 * Sections Module
 *
 * Provides course section management functionality.
 * Depends on Identity service for school and staff validation.
 */

import { Module } from '@nestjs/common';
import { SectionsController } from './sections.controller';
import { SectionsService } from './sections.service';
import { SectionEnrollmentService } from './section-enrollment.service';
import { SectionRulesService } from './section-rules.service';
import { SectionLifecycleService } from './section-lifecycle.service';
import { SectionRosterPdfService } from './section-roster-pdf.service';
import { SectionsSummaryService } from './sections-summary.service';
import { SectionTimetableService } from './section-timetable.service';
import { SectionAttentionService } from './section-attention.service';
import { SectionCopyYearService } from './section-copy-year.service';
import { SectionAddClassService } from './section-add-class.service';
import { ClassFixController } from './class-fix.controller';
import { ClassFixService } from './class-fix.service';
import { CoverOffersController } from './cover-offers.controller';
import { CoverOffersService } from './cover-offers.service';
import { MessagingModule } from '../messaging/messaging.module';
import { AttendancePolicyResolverService } from '../attendance/attendance-policy-resolver.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';

@Module({
  imports: [AuthModule, HttpClientModule, MessagingModule],
  controllers: [SectionsController, CoverOffersController, ClassFixController],
  providers: [
    SectionsService,
    SectionEnrollmentService,
    SectionRulesService,
    SectionLifecycleService,
    SectionRosterPdfService,
    SectionsSummaryService,
    SectionTimetableService,
    SectionAttentionService,
    SectionCopyYearService,
    SectionAddClassService,
    ClassFixService,
    CoverOffersService,
    AcademicAuditService,
    DynamoDBClientService,
    AcademicsEventsService,
    IdentityClientService,
    DataScopeService,
    SchoolCalendarService,
    TenantMetadataReaderService,
    AttendancePolicyResolverService,
    PermissionGuard,
    AcademicAggregatesStaffOnlyGuard,
  ],
  exports: [SectionsService, SectionEnrollmentService],
})
export class SectionsModule {}
