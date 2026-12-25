/**
 * Academics Service Root Module
 * 
 * Consolidated academic domain service providing:
 * - Student management
 * - Enrollment lifecycle
 * - Attendance tracking
 * - Grades and assessments
 * - Curriculum and scheduling (future)
 */

import { Module } from '@nestjs/common';
import { OpaqueCursorInterceptor, setAllOnTagReader } from '@app/common-utils';
import { TenantMetadataReaderService } from './common/services/tenant-metadata-reader.service';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { RevokedSessionGuard } from './common/guards/revoked-session.guard';
import { ReadOnlyAccessGuard } from './common/guards/read-only-access.guard';
import { PlanGuard } from './common/guards/plan.guard';
import { ConfigModule } from '@nestjs/config';
import { HttpClientModule } from '@app/http-client';
import { HealthModule } from '@app/health';
import { AnalyticsEventsModule, FeatureUsageInterceptor } from '@app/analytics-events';
import { StudentsModule } from './students/students.module';
import { EnrollmentModule } from './enrollment/enrollment.module';
import { AttendanceModule } from './attendance/attendance.module';
import { CoursesModule } from './courses/courses.module';
import { SectionsModule } from './sections/sections.module';
import { GradesModule } from './grades/grades.module';
import { ClassworkModule } from './classwork/classwork.module';
import { SectionAttendanceModule } from './section-attendance/section-attendance.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { ExamsModule } from './exams/exams.module';
import { ResultsModule } from './results/results.module';
import { PromotionRulesModule } from './promotion-rules/promotion-rules.module';
import { PromotionModule } from './promotion/promotion.module';
import { ExternalExamsModule } from './external-exams/external-exams.module';
import { BoardExamsModule } from './board-exams/board-exams.module';
import { FamiliesModule } from './families/families.module';
import { PeopleTagsModule } from './people-tags/people-tags.module';
import { WatchListModule } from './watch-list/watch-list.module';
import { ResidentialModule } from './residential/residential.module';
import { StandardsModule } from './standards/standards.module';
import { MessagingModule } from './messaging/messaging.module';
import { DiaryModule } from './diary/diary.module';
import { NoticesModule } from './notices/notices.module';
import { ClassroomStreamModule } from './stream/stream.module';
import { PtmModule } from './ptm/ptm.module';
import { GuardianFormsModule } from './guardian-forms/guardian-forms.module';
import { TransportModule } from './transport/transport.module';
import { HealthAlertModule } from './health-alerts/health-alert.module';
import { LibraryModule } from './library/library.module';
import { ExamSetupPreviewModule } from './exams/setup-preview/exam-setup-preview.module';
import { DevicesModule } from './devices/devices.module';
import { LessonLogModule } from './lesson-log/lesson-log.module';
import { AcademicAuditModule } from './audit/academic-audit.module';
import { AcademicRepairsModule } from './repairs/academic-repairs.module';
import { RecordDocumentsModule } from './record-documents/record-documents.module';
import { IssuedDocumentsModule } from './issued-documents/issued-documents.module';
import { StudentLeaveModule } from './student-leave/student-leave.module';
import { CollectorsModule } from './collectors/collectors.module';
import { IncidentsModule } from './incidents/incidents.module';
import { HealthRoomModule } from './health-room/health-room.module';
import { FeatureSwitchesModule } from './flags/flags.module';
import { AcademicsSearchModule } from './search/search.module';
import { DynamoDBClientService } from './common/services/dynamodb-client.service';
import { IdentityClientService } from './common/services/identity-client.service';
import { AcademicsEventsService } from './common/services/academics-events.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    AnalyticsEventsModule, // C0b — global FeatureUsage emit on non-GET requests
    HealthModule,
    HttpClientModule,
    StudentsModule,
    EnrollmentModule,
    AttendanceModule,
    CoursesModule,
    SectionsModule,
    GradesModule,
    ClassworkModule,
    SectionAttendanceModule,
    DashboardModule,
    ApprovalsModule,
    ExamsModule,
    ResultsModule,
    PromotionRulesModule,
    PromotionModule,
    ExternalExamsModule,
    BoardExamsModule,
    FamiliesModule,
    PeopleTagsModule,
    WatchListModule,
    ResidentialModule,
    StandardsModule,
    MessagingModule,
    DiaryModule,
    NoticesModule,
    ClassroomStreamModule,
    PtmModule,
    GuardianFormsModule,
    TransportModule,
    HealthAlertModule,
    LibraryModule,
    ExamSetupPreviewModule,
    DevicesModule,
    LessonLogModule,
    AcademicAuditModule,
    AcademicRepairsModule,
    RecordDocumentsModule,
    IssuedDocumentsModule,
    StudentLeaveModule,
    CollectorsModule,
    IncidentsModule,
    HealthRoomModule,
    FeatureSwitchesModule,
    AcademicsSearchModule,
  ],
  providers: [
    DynamoDBClientService,
    IdentityClientService,
    AcademicsEventsService,
    // C0b (2026-04-16) — register the FeatureUsage interceptor so non-GET
    // academic actions (POST /students, POST /attendance/bulk, PATCH /grades,
    // etc.) emit `feature.usage` events tagged with the caller's role. Until
    // now this fired only on identity routes, so parent/student writes here
    // were invisible to adoption metrics.
    // CORE-13.B09 (SEC-18) — first, so it is the outermost: cursors are opened
    // before anything reads them and sealed after everything else.
    { provide: APP_INTERCEPTOR, useClass: OpaqueCursorInterceptor },
    { provide: APP_INTERCEPTOR, useClass: FeatureUsageInterceptor },
    // CORE-9.B02 — a revoked identity session is refused here too.
    { provide: APP_GUARD, useClass: RevokedSessionGuard },
    // #2395 — 403 READ_ONLY_ACCESS on any write by a read-only (review) account; audits its reads.
    { provide: APP_GUARD, useClass: ReadOnlyAccessGuard },
    // #1958 — 403 PLAN_READ_ONLY / PLAN_SUSPENDED by the tenant's plan row.
    { provide: APP_GUARD, useClass: PlanGuard },
  ],
  exports: [DynamoDBClientService, IdentityClientService, AcademicsEventsService],
})
export class AcademicsModule {
  /** #2394 — the test-tenant all-on list applies only to a tenant whose tag reads internal-*. */
  constructor() {
    const metadata = new TenantMetadataReaderService();
    setAllOnTagReader(async (tenantId) => (await metadata.getTenantMetadata(tenantId)).tenantTag);
  }
}

