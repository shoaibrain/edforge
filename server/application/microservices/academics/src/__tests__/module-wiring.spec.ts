/**
 * Academics module-wiring contract test — A.4 incident retro.
 *
 * Catches the DI-graph bug class that took academics prod down on
 * 2026-05-23:
 *
 *   Nest can't resolve dependencies of the PermissionGuard
 *   (Reflector, ?). Please make sure that the argument
 *   IdentityClientService at index [1] is available in the
 *   ResultsModule context.
 *
 * **Root cause** was identical to the identity module-wiring incident
 * (2026-05-14): a feature module declared `PermissionGuard` as a
 * provider without also declaring `IdentityClientService`, which the
 * guard injects at construction time. Nest's root-module exports do
 * NOT propagate to child modules; every feature module must declare
 * its own `IdentityClientService` provider.
 *
 * **Why this test is static-metadata, not a full DI bootstrap:**
 * Mirrors `identity/src/__tests__/module-wiring.spec.ts` reasoning —
 * full bootstrap requires env vars + AWS auth at construction. Static
 * metadata read is cheaper, faster, and catches the exact bug class.
 *
 * **Forward rule** (per memory `feedback_module_wiring_invariant`):
 * any NEW academics feature module that uses `PermissionGuard` MUST
 * also declare `IdentityClientService` in providers AND register here
 * in `consumerModules` in the SAME PR.
 */

import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AbsenceNoticeScheduler } from '../messaging/absence-notices/absence-notice-scheduler.service';
import { AbsenceAutoNoticeSettingsService } from '../messaging/absence-notices/absence-auto-notice-settings.service';
import { AbsenceAutoNoticeController } from '../messaging/absence-notices/absence-auto-notice.controller';
import { ScoreSheetsService } from '../exams/score-sheets/score-sheets.service';
import { StandardsModule } from '../standards/standards.module';
import { MessagingModule } from '../messaging/messaging.module';
import { FeeReminderDeliveryService } from '../messaging/fee-reminders/fee-reminders.service';
import { FeeRemindersFlagGuard } from '../messaging/fee-reminders/fee-reminders-flag.guard';
import { FeeRemindersController } from '../messaging/fee-reminders/fee-reminders.controller';
import { FinanceFeeReminderReader } from '../messaging/fee-reminders/finance-fee-reminder-reader';
import { DiaryModule } from '../diary/diary.module';
import { NoticesModule } from '../notices/notices.module';
import { ClassroomStreamModule } from '../stream/stream.module';
import { NoticeReadersService } from '../notices/notice-readers.service';
import { NoticeAnnouncerService } from '../notices/notice-announcer.service';
import { NoticesController } from '../notices/notices.controller';
import { PtmModule } from '../ptm/ptm.module';
import { GuardianFormsModule } from '../guardian-forms/guardian-forms.module';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { SystemInboxService } from '../messaging/system/system-inbox.service';
import { BillingMessagesController } from '../messaging/billing-messages/billing-messages.controller';
import { BillingMessagesService } from '../messaging/billing-messages/billing-messages.service';
import { FinanceBillingMessageReader } from '../messaging/billing-messages/finance-billing-message-reader';
import { BillingMessagesFlagGuard } from '../messaging/billing-messages/billing-messages-flag.guard';
import { ConversationsController } from '../messaging/conversations/conversations.controller';
import { ChildTeachersService } from '../messaging/conversations/child-teachers.service';
import { ConversationsService } from '../messaging/conversations/conversations.service';
import { ConversationsFlagGuard } from '../messaging/conversations/conversations-flag.guard';
import { MessagePrefsController } from '../messaging/prefs/message-prefs.controller';
import { MessagePrefsService } from '../messaging/prefs/message-prefs.service';
import { MessagePrefsFlagGuard } from '../messaging/prefs/message-prefs-flag.guard';
import { SystemInboxController } from '../messaging/system/system-inbox.controller';
import { SystemMessagesFlagGuard } from '../messaging/system/system-messages-flag.guard';
import { TransportModule } from '../transport/transport.module';
import { HealthAlertModule } from '../health-alerts/health-alert.module';
import { BusAlertsService } from '../transport/bus-alerts.service';
import { TransportService } from '../transport/transport.service';
import { TransportFeesService } from '../transport/transport-fees.service';
import { TransportController } from '../transport/transport.controller';
import { FinanceFeeReader } from '../transport/finance-fee-reader';
import { BusTrackingService } from '../transport/bus-tracking.service';
import { BusTrackingController } from '../transport/bus-tracking.controller';
import { PlanChangesService } from '../transport/plan-changes.service';
import { PlanChangesController } from '../transport/plan-changes.controller';
import { LibraryModule } from '../library/library.module';
import { ExamSetupPreviewModule } from '../exams/setup-preview/exam-setup-preview.module';
import { ExamSetupPreviewService } from '../exams/setup-preview/exam-setup-preview.service';
import { ExamSetupPreviewController } from '../exams/setup-preview/exam-setup-preview.controller';
import { LibraryService } from '../library/library.service';
import { LibraryController } from '../library/library.controller';
import { DevicesModule } from '../devices/devices.module';
import { DevicesService } from '../devices/devices.service';
import { DevicesController } from '../devices/devices.controller';
import { DeviceEventsService } from '../devices/device-events.service';
import { FinanceInvoiceReader } from '../library/finance-invoice-reader';
import { LessonLogModule } from '../lesson-log/lesson-log.module';
import { MessagesController } from '../messaging/messages.controller';
import { StaffMessagesService } from '../messaging/staff-messages.service';
import { GuardianMessagesController } from '../messaging/guardian-messages.controller';
import { AbsenceTextsService } from '../messaging/absence-texts.service';
import { SmsWalletService } from '../messaging/sms-wallet.service';
import { AcademicAuditModule } from '../audit/academic-audit.module';
import { AcademicAuditController } from '../audit/academic-audit.controller';
import { AcademicAuditReaderService } from '../audit/academic-audit-reader.service';
import { AcademicRepairsModule } from '../repairs/academic-repairs.module';
import { RecordDocumentsModule } from '../record-documents/record-documents.module';
import { RecordDocumentsService } from '../record-documents/record-documents.service';
import { SchoolDocumentsController, StaffDocumentsController, VehicleDocumentsController } from '../record-documents/record-documents.controller';
import { IssuedDocumentsModule } from '../issued-documents/issued-documents.module';
import { IssuedDocumentsService } from '../issued-documents/issued-documents.service';
import { ExamRoutineService } from '../issued-documents/exam-routine.service';
import { DocVerifyIndexService } from '../issued-documents/doc-verify-index.service';
import { ResultPapersService } from '../issued-documents/result-papers.service';
import { IssuedDocumentsController } from '../issued-documents/issued-documents.controller';
import { IdCardsService } from '../issued-documents/id-cards.service';
import { GradeSheetBatchService } from '../issued-documents/grade-sheet-batch.service';
import { GradeSheetMergeService } from '../issued-documents/grade-sheet-merge.service';
import { AdmitCardsController, IdCardsController, InvigilationRosterController, ExamRoutineController, SeatPlanController, StaffIdCardsController } from '../issued-documents/id-cards.controller';
import { InvigilationRosterService } from '../issued-documents/invigilation-roster.service';
import { SeatPlanService } from '../issued-documents/seat-plan.service';
import { AdmitCardsService } from '../issued-documents/admit-cards.service';
import { CardCheckService } from '../issued-documents/card-check.service';
import { ExamProgressService } from '../exams/exam-progress.service';
import { StaffIdCardsService } from '../issued-documents/staff-id-cards.service';
import { StudentLeaveModule } from '../student-leave/student-leave.module';
import { CollectorsModule } from '../collectors/collectors.module';
import { CollectorsService } from '../collectors/collectors.service';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { CollectorsController, GateCollectorsController } from '../collectors/collectors.controller';
import { IncidentsModule } from '../incidents/incidents.module';
import { IncidentsService } from '../incidents/incidents.service';
import { HealthRoomModule } from '../health-room/health-room.module';
import { RESIDENCE_WARDEN_AUTHORITY } from '../common/decorators/residence-warden-access.decorator';
import { AcademicRepairsController } from '../repairs/academic-repairs.controller';
import { AcademicRepairsService } from '../repairs/academic-repairs.service';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { StudentsService } from '../students/students.service';
import { CoursesService } from '../courses/courses.service';
import { ExamCoursesService } from '../exams/exam-courses.service';
import { ClassworkService } from '../classwork/classwork.service';
import { ContentStandardsService } from '../standards/content-standards.service';
import { ContentStandardsController } from '../standards/content-standards.controller';
import { LearningStandardsService } from '../standards/learning-standards.service';
import { LearningStandardsController } from '../standards/learning-standards.controller';
import { StandardsImportService } from '../standards/standards-import.service';
import { StandardsImportController } from '../standards/standards-import.controller';
import { CourseStandardsMigrationService } from '../standards/course-standards-migration.service';
import { CourseStandardsMigrationController } from '../standards/course-standards-migration.controller';
import { StandardAlignmentService } from '../standards/standard-alignment.service';
import { StandardsCoverageService } from '../standards/standards-coverage.service';
import { StandardEquivalencesService } from '../standards/standard-equivalences.service';
import { StandardEquivalencesController } from '../standards/standard-equivalences.controller';
import { ClassworkAttachmentsService } from '../classwork/classwork-attachments.service';
import { ClassworkAttachmentsController } from '../classwork/classwork-attachments.controller';
import { AcademicFileStorageService } from '../common/services/academic-file-storage.service';
import { DocumentObjectStorage } from '@app/common-utils';
import { StudentDocumentsService } from '../students/student-documents.service';
import { StudentDocumentPhotoService } from '../students/student-document-photo.service';
import { StudentDocumentPhotoController } from '../students/student-document-photo.controller';
import { StudentSelfPhotoService } from '../students/student-self-photo.service';
import { GuardianConsentService } from '../students/guardian-consent.service';
import { GuardianConsentController } from '../students/guardian-consent.controller';
import { StudentDocumentsController } from '../students/student-documents.controller';
import { StudentDocumentMatchService } from '../students/student-document-match.service';
import { StudentDocumentMatchController } from '../students/student-document-match.controller';
import { ExamsModule } from '../exams/exams.module';
import { ExamScoresService } from '../exams/exam-scores.service';
import { ResultsModule } from '../results/results.module';
import { CoursesModule } from '../courses/courses.module';
import { CourseRulesService } from '../courses/course-rules.service';
import { GradeLevelRulesService } from '../courses/grade-level-rules.service';
import { GradeLevelRulesController } from '../courses/grade-level-rules.controller';
import { GradesModule } from '../grades/grades.module';
import { EnrollmentModule } from '../enrollment/enrollment.module';
import { AttendanceModule } from '../attendance/attendance.module';
import { SectionsModule } from '../sections/sections.module';
import { SectionAttendanceModule } from '../section-attendance/section-attendance.module';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import { SectionAttendanceController } from '../section-attendance/section-attendance.controller';
import { ClassworkModule } from '../classwork/classwork.module';
import { ClassworkDueService } from '../classwork/classwork-due.service';
import { DashboardModule } from '../dashboard/dashboard.module';
import { ApprovalsModule } from '../approvals/approvals.module';
import { ApprovalsInboxService } from '../approvals/approvals-inbox.service';
import { ApprovalsNudgesService } from '../approvals/approvals-nudges.service';
import { StudentLeaveService } from '../student-leave/student-leave.service';
import { GuardianFormsService } from '../guardian-forms/guardian-forms.service';
import { GuardianFormRemindService } from '../guardian-forms/guardian-form-remind.service';
import { IdentityLeaveReader } from '../approvals/identity-leave-reader';
import { FinanceApprovalsReader } from '../approvals/finance-approvals-reader';
import { DashboardService } from '../dashboard/dashboard.service';
import { MarksLeftService } from '../dashboard/marks-left.service';
import { AttendanceService } from '../attendance/attendance.service';
import { StudentsModule } from '../students/students.module';
import { PromotionRulesModule } from '../promotion-rules/promotion-rules.module';
import { PromotionModule } from '../promotion/promotion.module';
import { ExternalExamsModule } from '../external-exams/external-exams.module';
import { BoardExamsModule } from '../board-exams/board-exams.module';
import { FamiliesModule } from '../families/families.module';
import { AcademicsSearchModule } from '../search/search.module';
import { AcademicsSearchService } from '../search/search.service';
import { SectionsService } from '../sections/sections.service';
import { PeopleTagsModule } from '../people-tags/people-tags.module';
import { WatchListModule } from '../watch-list/watch-list.module';
import { ResidentialModule } from '../residential/residential.module';
import { FamiliesService } from '../families/families.service';
import { FamilySearchService } from '../families/family-search';
import { SiblingDismissalsService } from '../families/sibling-dismissals';
import { FamilyGroupsFlagGuard } from '../families/family-groups-flag.guard';
import { FamiliesStaffOnlyGuard } from '../families/families-staff-only.guard';
import { EnrollmentExportGuard } from '../enrollment/enrollment-export.guard';
import { DataScopeService } from '../common/services/data-scope.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { AttendancePolicyResolverService } from '../attendance/attendance-policy-resolver.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { MonthlyReportService } from '../attendance/monthly-report.service';
import { StudentDayService } from '../attendance/student-day.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StudentWriteSchoolGuard } from '../students/student-write-school.guard';
import { GuardianDirectoryService } from '../students/guardian-directory';
import { AdmissionsService } from '../students/admissions.service';
import { AdmissionsController } from '../students/admissions.controller';
import { SharedContactsService } from '../students/shared-contacts';
import { ContactsService } from '../students/contacts/contacts.service';
import { SharedContactsController } from '../students/shared-contacts.controller';
import { ImportMappingsService } from '../students/import-mappings';
import { RecordAccessController } from '../students/record-access.controller';
import { RecordAccessService } from '../students/record-access.service';
import { ImportUndoService } from '../students/import-undo.service';
import { IemisImportJobsService } from '../students/iemis-import-jobs.service';
import { HttpClientModule, HttpClientService } from '@app/http-client';
import { ImportMappingsController } from '../students/import-mappings.controller';
import { InquiriesController } from '../inquiries/inquiries.controller';
import { InquiryPublicLinkService } from '../inquiries/inquiry-public-link.service';
import { PublicInquiriesController } from '../inquiries/public-inquiries.controller';
import { InquiriesService } from '../inquiries/inquiries.service';
import { StudentMergeService } from '../students/student-merge.service';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { SectionRulesService } from '../sections/section-rules.service';
import { SectionLifecycleService } from '../sections/section-lifecycle.service';
import { SectionRosterPdfService } from '../sections/section-roster-pdf.service';
import { SectionsSummaryService } from '../sections/sections-summary.service';
import { SectionAddClassService } from '../sections/section-add-class.service';
import { SectionTimetableService } from '../sections/section-timetable.service';
import { SectionAttentionService } from '../sections/section-attention.service';
import { PromotionEvaluatorService } from '../promotion/promotion-evaluator.service';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import { SECTION_STAFF_WRITE_KEY } from '../common/decorators/section-staff-write.decorator';

function getModuleProviders(moduleClass: any): any[] {
  return Reflect.getMetadata('providers', moduleClass) ?? [];
}

// Every academics module that uses PermissionGuard goes here.
// New modules MUST be added when they import PermissionGuard.
const consumerModules = [
  { module: ExamsModule, name: 'ExamsModule' },
  { module: ResultsModule, name: 'ResultsModule' },
  { module: CoursesModule, name: 'CoursesModule' },
  { module: GradesModule, name: 'GradesModule' },
  { module: EnrollmentModule, name: 'EnrollmentModule' },
  { module: AttendanceModule, name: 'AttendanceModule' },
  { module: SectionsModule, name: 'SectionsModule' },
  { module: SectionAttendanceModule, name: 'SectionAttendanceModule' },
  { module: ClassworkModule, name: 'ClassworkModule' },
  { module: DashboardModule, name: 'DashboardModule' },
  // #1601 — the approvals inbox; read-only (excluded from the AcademicsEventsService check below).
  { module: ApprovalsModule, name: 'ApprovalsModule' },
  { module: StudentsModule, name: 'StudentsModule' },
  // Sprint D.2.2 — new CRUD module under PermissionGuard.
  { module: PromotionRulesModule, name: 'PromotionRulesModule' },
  // Sprint D.2 Phase 3 — D.2.5 + D.2.6 endpoints under PermissionGuard
  // (PromotionBatchController). PromotionModule now declares
  // PermissionGuard + IdentityClientService, so it joins the consumer
  // list (previously a pure-function-only module per Phase 2).
  { module: PromotionModule, name: 'PromotionModule' },
  // Sprint GB2.3 — board-exam list endpoint under PermissionGuard. Read-only
  // (lazy-seed is an internal side-effect, no domain-event emit), so it is
  // excluded from the AcademicsEventsService write-path check below.
  { module: BoardExamsModule, name: 'BoardExamsModule' },
  // EPIC-FB FB-1.6 — family CRUD + membership under PermissionGuard. Writes
  // but intentionally emits NO EventBridge events (family events dropped as
  // consumer-less by the epic's adversarial review, Appendix B #9; audit is
  // structured logs) — excluded from the AcademicsEventsService check below.
  { module: FamiliesModule, name: 'FamiliesModule' },
  // #1948 — tags and saved groups; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: PeopleTagsModule, name: 'PeopleTagsModule' },
  // #2499 — the counselor's watch list; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: WatchListModule, name: 'WatchListModule' },
  // ACAD-S8 — curriculum standards; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: StandardsModule, name: 'StandardsModule' },
  // ACAD-S9 — messaging; audited sends, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: MessagingModule, name: 'MessagingModule' },
  // #1779 — class daily diary; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: DiaryModule, name: 'DiaryModule' },
  // #1779 — the notice board; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: NoticesModule, name: 'NoticesModule' },
  // #2379 — the classroom stream; no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: ClassroomStreamModule, name: 'ClassroomStreamModule' },
  // #1779 — parent-teacher meetings; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: PtmModule, name: 'PtmModule' },
  // #1778 — guardian forms; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: GuardianFormsModule, name: 'GuardianFormsModule' },
  // #1935 — transport; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: TransportModule, name: 'TransportModule' },
  { module: HealthAlertModule, name: 'HealthAlertModule' },
  // #1936 — the library; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: LibraryModule, name: 'LibraryModule' },
  // #1934 follow-up — attendance devices; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: DevicesModule, name: 'DevicesModule' },
  // #1779 — lesson plan and syllabus-coverage log; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: LessonLogModule, name: 'LessonLogModule' },
  // ACAD-S10 — the academic audit read; read-only
  // (excluded from the AcademicsEventsService check below).
  { module: AcademicAuditModule, name: 'AcademicAuditModule' },
  // ACAD-S10 — owner-approved repairs; audited, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: AcademicRepairsModule, name: 'AcademicRepairsModule' },
  // #1847 — staff and school documents; audited, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: RecordDocumentsModule, name: 'RecordDocumentsModule' },
  // #1947 — residential life; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: ResidentialModule, name: 'ResidentialModule' },
  // #1778 — student leave requests; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: StudentLeaveModule, name: 'StudentLeaveModule' },
  // #2431 — collectors and never-hand-to; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: CollectorsModule, name: 'CollectorsModule' },
  // #2419 — incidents; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: IncidentsModule, name: 'IncidentsModule' },
  // #2384 — health room; audited writes, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: HealthRoomModule, name: 'HealthRoomModule' },
  // #1865 — exam setup preview; read-only
  // (excluded from the AcademicsEventsService check below).
  { module: ExamSetupPreviewModule, name: 'ExamSetupPreviewModule' },
  // #1858 B3 — issued certificates; audited, no domain events
  // (excluded from the AcademicsEventsService check below).
  { module: IssuedDocumentsModule, name: 'IssuedDocumentsModule' },
];

describe('Academic audit writer wiring (ACAD-1.B13)', () => {
  it.each(consumerModules)('$name provides AcademicAuditService when any of its providers inject it', ({ module }) => {
    const providers = getModuleProviders(module);
    const injects = providers.some((p: any) => (Reflect.getMetadata('design:paramtypes', p) ?? []).includes(AcademicAuditService));
    if (injects) expect(providers).toContain(AcademicAuditService);
  });

  it('CoursesModule injects it (course activation is audited, ACAD-1.B07)', () => {
    expect(getModuleProviders(CoursesModule)).toContain(AcademicAuditService);
  });
});

describe('Course rules wiring (ACAD-2.B02)', () => {
  it('CoursesModule provides CourseRulesService and its IdentityClientService dependency', () => {
    const providers = getModuleProviders(CoursesModule);
    expect(providers).toContain(CourseRulesService);
    expect(providers).toContain(IdentityClientService);
    expect(providers).toContain(DynamoDBClientService);
  });

  it('CoursesModule serves the grade-level rules with their audit writer (ACAD-2.B08)', () => {
    expect(Reflect.getMetadata('controllers', CoursesModule)).toContain(GradeLevelRulesController);
    expect(getModuleProviders(CoursesModule)).toEqual(expect.arrayContaining([GradeLevelRulesService, AcademicAuditService, DynamoDBClientService]));
  });

  it('CoursesModule provides DataScopeService and its deps for the unplaced-students read (ACAD-2.B10)', () => {
    expect(getModuleProviders(CoursesModule)).toEqual(expect.arrayContaining([DataScopeService, IdentityClientService, DynamoDBClientService]));
  });

  it('CoursesModule provides AcademicAggregatesStaffOnlyGuard for the usage read (ACAD-2.B04)', () => {
    expect(getModuleProviders(CoursesModule)).toContain(AcademicAggregatesStaffOnlyGuard);
  });
});

describe('Sections wiring (ACAD-3.B05, 3.B06, 3.B09)', () => {
  it('SectionsModule provides the classroom rules, close/reopen, the roster PDF, the audit writer and the staff-only guard with their deps', () => {
    expect(getModuleProviders(SectionsModule)).toEqual(expect.arrayContaining([
      SectionRulesService, SectionLifecycleService, SectionRosterPdfService, SectionEnrollmentService, SectionsSummaryService, SectionTimetableService, SectionAttentionService, SectionAddClassService, AcademicAuditService,
      AcademicAggregatesStaffOnlyGuard, IdentityClientService, DataScopeService, DynamoDBClientService,
      SchoolCalendarService, TenantMetadataReaderService,
    ]));
  });

  it.each([SectionRulesService, SectionLifecycleService, SectionRosterPdfService, SectionEnrollmentService, SectionsSummaryService, SectionTimetableService, SectionAttentionService, SectionAddClassService, SchoolCalendarService, AttendancePolicyResolverService, AcademicAggregatesStaffOnlyGuard])(
    'every constructor dependency of %p is provided by SectionsModule',
    (provider) => {
      const providers = getModuleProviders(SectionsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', provider) ?? [];
      for (const dep of deps) expect(providers).toContain(dep);
    },
  );
});

describe('HealthAlertModule wiring', () => {
  it('provides every constructor dependency of the health alert service', () => {
    const providers = getModuleProviders(HealthAlertModule);
    const service = providers.find((p) => p.name === 'HealthAlertService');
    const deps: unknown[] = Reflect.getMetadata('design:paramtypes', service) ?? [];
    expect(deps.length).toBeGreaterThan(0);
    for (const dep of deps) expect(providers).toContain(dep);
  });
});

describe('Section-staff write authority wiring (ACAD-4.B01)', () => {
  const grantsStaff = (module: any) => (Reflect.getMetadata('controllers', module) ?? []).some((controller: any) =>
    Object.getOwnPropertyNames(controller.prototype).some((name) => Reflect.getMetadata(SECTION_STAFF_WRITE_KEY, controller.prototype[name])));

  it('the classwork, diary, lesson-log, grades and section-attendance routes carry @SectionStaffWrite()', () => {
    expect(consumerModules.filter(({ module }) => grantsStaff(module)).map(({ name }) => name).sort())
      .toEqual(['ClassworkModule', 'DiaryModule', 'GradesModule', 'LessonLogModule', 'SectionAttendanceModule']);
  });

  it.each(consumerModules)('$name provides SectionStaffAuthorityService and its deps when a route carries @SectionStaffWrite()', ({ module }) => {
    if (!grantsStaff(module)) return;
    const providers = getModuleProviders(module);
    expect(providers).toEqual(expect.arrayContaining([SectionStaffAuthorityService, IdentityClientService, DynamoDBClientService, PermissionGuard]));
  });
});

describe('Academics module-wiring contract — DI graph completeness', () => {
  describe('Every module that declares PermissionGuard also declares its IdentityClientService dep', () => {
    it.each(consumerModules)(
      '$name.providers includes IdentityClientService (PermissionGuard dep)',
      ({ module }) => {
        const providers = getModuleProviders(module);
        if (providers.includes(PermissionGuard)) {
          expect(providers).toContain(IdentityClientService);
        }
      },
    );

    it.each(consumerModules)(
      '$name.providers includes PermissionGuard',
      ({ module }) => {
        const providers = getModuleProviders(module);
        expect(providers).toContain(PermissionGuard);
      },
    );
  });

  describe('Every consumer module declares DynamoDBClientService', () => {
    it.each(consumerModules)(
      '$name.providers includes DynamoDBClientService',
      ({ module }) => {
        const providers = getModuleProviders(module);
        expect(providers).toContain(DynamoDBClientService);
      },
    );
  });

  // AcademicsEventsService is required by every write-path module
  // (anything that emits domain events). DashboardModule is read-only
  // (cache + aggregate) and intentionally does NOT emit, so it's
  // excluded here. New write-path modules should be added.
  describe('Every write-path module declares AcademicsEventsService', () => {
    const writePathModules = consumerModules.filter(
      (m) =>
        m.name !== 'DashboardModule' &&
        m.name !== 'ApprovalsModule' &&
        m.name !== 'BoardExamsModule' &&
        m.name !== 'FamiliesModule' &&
        m.name !== 'PeopleTagsModule' &&
        m.name !== 'WatchListModule' &&
        m.name !== 'StandardsModule' &&
        m.name !== 'MessagingModule' &&
        m.name !== 'DiaryModule' &&
        m.name !== 'NoticesModule' &&
        m.name !== 'ClassroomStreamModule' &&
        m.name !== 'PtmModule' &&
        m.name !== 'TransportModule' &&
        m.name !== 'LibraryModule' &&
        m.name !== 'DevicesModule' &&
        m.name !== 'GuardianFormsModule' &&
        m.name !== 'LessonLogModule' &&
        m.name !== 'AcademicAuditModule' &&
        m.name !== 'AcademicRepairsModule' &&
        m.name !== 'RecordDocumentsModule' &&
        m.name !== 'IssuedDocumentsModule' &&
        m.name !== 'StudentLeaveModule' &&
        m.name !== 'CollectorsModule' &&
        m.name !== 'IncidentsModule' &&
        m.name !== 'HealthRoomModule' &&
        m.name !== 'ResidentialModule' &&
        m.name !== 'ExamSetupPreviewModule',
    );

    it.each(writePathModules)(
      '$name.providers includes AcademicsEventsService',
      ({ module }) => {
        const providers = getModuleProviders(module);
        expect(providers).toContain(AcademicsEventsService);
      },
    );
  });

  // ============================================================================
  // Sprint D.2 Phase 3 — Cross-year handoff wiring guards
  // ============================================================================
  //
  // The Phase 2 invariant "PromotionModule is pure-function-only" was
  // relaxed in Phase 3 when D.2.5 + D.2.6 endpoints landed under
  // PermissionGuard. The one Phase 2 contract that MUST survive is:
  // PromotionEvaluatorService stays in the providers list so existing
  // consumers keep resolving it.
  describe('Evaluator-still-registered (Sprint D.2.4 carryover)', () => {
    it('PromotionModule.providers still includes PromotionEvaluatorService', () => {
      const providers = getModuleProviders(PromotionModule);
      expect(providers).toContain(PromotionEvaluatorService);
    });
  });

  // ResultCardsService.publishResultCard (A.4.5) fires the cross-year
  // handoff via synchronous DI on EnrollmentTransitionHandlerService,
  // which in turn injects EnrollmentFlipService. Both providers MUST be
  // declared on ResultsModule. Missing either provider would crash the
  // publish path on the first terminal-exam publish.
  describe('D.2.9 cross-year handoff wiring (ResultsModule)', () => {
    it('ResultsModule.providers includes EnrollmentTransitionHandlerService (D.2.9)', () => {
      const providers = getModuleProviders(ResultsModule);
      const provNames = providers.map((p: { name?: string } | string) =>
        typeof p === 'string' ? p : p?.name ?? String(p),
      );
      expect(provNames).toContain('EnrollmentTransitionHandlerService');
    });

    it('ResultsModule.providers includes EnrollmentFlipService (D.2.10)', () => {
      const providers = getModuleProviders(ResultsModule);
      const provNames = providers.map((p: { name?: string } | string) =>
        typeof p === 'string' ? p : p?.name ?? String(p),
      );
      expect(provNames).toContain('EnrollmentFlipService');
    });
  });

  // ============================================================================
  // Sprint D.3 — ExternalAssessment family (foundation; controllers in D.4+)
  // ============================================================================
  //
  // ExternalExamsModule is a SHELL in this sprint — zero providers, zero
  // controllers. D.4 / D.5 / D.6 add their controllers + services under
  // this module. The shell ships now to honor the
  // [[feedback-module-wiring-invariant]] discipline at module-introduction
  // time, not retrofitted.
  //
  // These assertions:
  //   1-4. EntityKeyBuilder methods exist + return the expected shape
  //        for the 6 new entity types
  //   5.   The lock builder (companion to ExternalExamRegistration)
  //        exists + is deterministic on (schoolId, studentId, examType,
  //        examYear)
  //   6.   ExternalExamsModule shell has zero providers (Phase-2
  //        contract; D.4 PR will relax this)
  //   7.   ExternalExamsModule shell has zero controllers
  describe('D.3 ExternalAssessment family — foundation wiring', () => {
    it('EntityKeyBuilder.rubricCategory returns RUBRIC_CATEGORY#{schoolId}#{categoryId}', () => {
      expect(EntityKeyBuilder.rubricCategory('S', 'C')).toBe('RUBRIC_CATEGORY#S#C');
    });

    it('EntityKeyBuilder.externalExamRegistration returns EXT_EXAM_REG#{schoolId}#{registrationId}', () => {
      expect(EntityKeyBuilder.externalExamRegistration('S', 'R')).toBe('EXT_EXAM_REG#S#R');
    });

    it('EntityKeyBuilder.internalAssessment returns INTERNAL_ASSESSMENT#{registrationId}#{assessmentId}', () => {
      expect(EntityKeyBuilder.internalAssessment('R', 'A')).toBe('INTERNAL_ASSESSMENT#R#A');
    });

    it('EntityKeyBuilder.externalExamAdmitCard returns EXT_ADMIT_CARD#{registrationId} (1:1)', () => {
      expect(EntityKeyBuilder.externalExamAdmitCard('R')).toBe('EXT_ADMIT_CARD#R');
    });

    it('EntityKeyBuilder.externalExamResult returns EXT_EXAM_RESULT#{registrationId} (1:1)', () => {
      expect(EntityKeyBuilder.externalExamResult('R')).toBe('EXT_EXAM_RESULT#R');
    });

    it('EntityKeyBuilder.externalExamRetake returns EXT_EXAM_RETAKE#{originalResultId}#{retakeId}', () => {
      expect(EntityKeyBuilder.externalExamRetake('Res', 'Rt')).toBe('EXT_EXAM_RETAKE#Res#Rt');
    });

    it('EntityKeyBuilder.externalExamRegistrationLock is deterministic on (schoolId, studentId, examType, examYear)', () => {
      const k1 = EntityKeyBuilder.externalExamRegistrationLock('S', 'St', 'BLE', 2083);
      const k2 = EntityKeyBuilder.externalExamRegistrationLock('S', 'St', 'BLE', 2083);
      expect(k1).toBe(k2);
      expect(k1).toBe('EXT_EXAM_REG_LOCK#S#St#BLE#2083');
    });

    it('EntityKeyBuilder.externalExamSymbolLock is deterministic on (examType, examYear, symbolNumber)', () => {
      const k1 = EntityKeyBuilder.externalExamSymbolLock('BLE', 2083, 'SYM-007');
      const k2 = EntityKeyBuilder.externalExamSymbolLock('BLE', 2083, 'SYM-007');
      expect(k1).toBe(k2);
      expect(k1).toBe('EXT_EXAM_SYMBOL_LOCK#BLE#2083#SYM-007');
    });

    it('ExternalExamsModule shell has ZERO providers (D.3 foundation only)', () => {
      const providers = getModuleProviders(ExternalExamsModule);
      expect(providers).toHaveLength(0);
    });

    it('ExternalExamsModule shell has ZERO controllers (D.4 adds them)', () => {
      const controllers = Reflect.getMetadata('controllers', ExternalExamsModule) ?? [];
      expect(controllers).toHaveLength(0);
    });
  });

  // ============================================================================
  // Sprint 2 — AttendancePolicyResolverService injects IdentityClientService +
  // TenantMetadataReaderService; both must be declared on AttendanceModule.
  // ============================================================================
  it('EnrollmentModule provides the reader for another school\'s year end', () => {
    expect(getModuleProviders(EnrollmentModule)).toEqual(expect.arrayContaining([EnrollmentService, TenantMetadataReaderService]));
  });

  describe('Attendance policy resolver wiring (Sprint 2)', () => {
    it('AttendanceModule.providers includes the resolver + its TenantMetadataReaderService dep', () => {
      const providers = getModuleProviders(AttendanceModule);
      expect(providers).toContain(AttendancePolicyResolverService);
      expect(providers).toContain(TenantMetadataReaderService);
    });

    it('AttendanceModule.providers includes the ACAD-7.B01 school calendar and its deps', () => {
      const providers = getModuleProviders(AttendanceModule);
      expect(providers).toEqual(expect.arrayContaining([SchoolCalendarService, IdentityClientService, TenantMetadataReaderService]));
    });

    it('AttendanceModule.providers includes the ACAD-7.B06 monthly report and its deps', () => {
      const providers = getModuleProviders(AttendanceModule);
      expect(providers).toEqual(expect.arrayContaining([MonthlyReportService, SchoolCalendarService, DataScopeService, DynamoDBClientService, StudentDayService, AttendancePolicyResolverService]));
    });
  });

  // ============================================================================
  // Sprint 4 (S4.T4) — SchoolAttendancDerivationService now injects the policy
  // resolver to suppress derivation in `daily` schools. SectionAttendanceModule
  // provides the derivation service, so it must also provide the resolver and
  // the resolver's TenantMetadataReaderService dep, or the container crashes on
  // bootstrap (which nest build + unit tests do NOT catch).
  // ============================================================================
  describe('Section-attendance derivation wiring (Sprint 4)', () => {
    it('SectionAttendanceModule.providers includes the resolver + its TenantMetadataReaderService dep', () => {
      const providers = getModuleProviders(SectionAttendanceModule);
      expect(providers).toContain(AttendancePolicyResolverService);
      expect(providers).toContain(TenantMetadataReaderService);
    });

    it('SectionAttendanceModule provides the absence-notice scheduler with its readers, and its controller takes it (#2498)', () => {
      const providers = getModuleProviders(SectionAttendanceModule);
      expect(providers).toEqual(expect.arrayContaining([AbsenceNoticeScheduler, DynamoDBClientService, IdentityClientService, AttendancePolicyResolverService, TenantMetadataReaderService]));
      expect(Reflect.getMetadata('design:paramtypes', AbsenceNoticeScheduler)).toEqual([DynamoDBClientService, IdentityClientService, AttendancePolicyResolverService, TenantMetadataReaderService]);
      expect(Reflect.getMetadata('design:paramtypes', SectionAttendanceController)).toEqual([SectionAttendanceService, AbsenceNoticeScheduler]);
    });

    it('MessagingModule registers the absence-notice setting routes with the readers they need (#2498)', () => {
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(AbsenceAutoNoticeController);
      expect(getModuleProviders(MessagingModule)).toEqual(expect.arrayContaining([AbsenceAutoNoticeSettingsService, DataScopeService, AcademicAuditService, DynamoDBClientService]));
      expect(Reflect.getMetadata('design:paramtypes', AbsenceAutoNoticeSettingsService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService]);
    });
  });

  // ============================================================================
  // EPIC-FB FB-1.6 — FamiliesModule wiring
  // ============================================================================
  //
  // Both family controllers sit behind FamilyGroupsFlagGuard (feature flag →
  // 404 when FAMILY_GROUPS_ENABLED === 'false'); the guard must be declared
  // as a provider so Nest can resolve it in this module's context.
  describe('FamiliesModule wiring (EPIC-FB FB-1.6)', () => {
    it('FamiliesModule.providers includes FamiliesService + FamilyGroupsFlagGuard', () => {
      const providers = getModuleProviders(FamiliesModule);
      const provNames = providers.map((p: { name?: string } | string) =>
        typeof p === 'string' ? p : p?.name ?? String(p),
      );
      expect(provNames).toContain('FamiliesService');
      expect(providers).toContain(FamilyGroupsFlagGuard);
    });

    it('FamiliesModule.providers includes FamiliesStaffOnlyGuard and its DI graph (CORE-1.B03)', () => {
      const providers = getModuleProviders(FamiliesModule);
      expect(providers).toContain(FamiliesStaffOnlyGuard);
      expect(providers).toContain(DataScopeService);
      expect(providers).toContain(IdentityClientService);
      expect(providers).toContain(DynamoDBClientService);
    });

    it('EnrollmentModule.providers includes EnrollmentExportGuard and IdentityClientService (CORE-1.B04)', () => {
      const providers = getModuleProviders(EnrollmentModule);
      expect(providers).toContain(EnrollmentExportGuard);
      expect(providers).toContain(IdentityClientService);
    });

    it('FamiliesModule registers both controllers (school-scoped + student view)', () => {
      const controllers = Reflect.getMetadata('controllers', FamiliesModule) ?? [];
      const names = controllers.map((c: { name?: string }) => c?.name);
      expect(names).toContain('FamiliesController');
      expect(names).toContain('StudentFamilyController');
    });

    it('FamiliesModule provides FamilySearchService and its dependencies (ACAD-6.B03)', () => {
      const providers = getModuleProviders(FamiliesModule);
      for (const dep of [FamilySearchService, GuardianDirectoryService, DataScopeService, DynamoDBClientService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('design:paramtypes', FamilySearchService)).toEqual([DynamoDBClientService, DataScopeService, GuardianDirectoryService]);
    });

    it('FamiliesModule provides SiblingDismissalsService and registers its controller (ACAD-6.B05)', () => {
      expect(getModuleProviders(FamiliesModule)).toContain(SiblingDismissalsService);
      expect((Reflect.getMetadata('controllers', FamiliesModule) ?? []).map((c: { name?: string }) => c?.name)).toContain('SiblingDismissalsController');
      expect(Reflect.getMetadata('design:paramtypes', SiblingDismissalsService)).toEqual([DynamoDBClientService]);
    });
  });

  describe('AcademicAggregatesStaffOnlyGuard wiring (CORE-2.B09)', () => {
    it.each([
      { module: DashboardModule, name: 'DashboardModule' },
      { module: AttendanceModule, name: 'AttendanceModule' },
    ])('$name.providers contains AcademicAggregatesStaffOnlyGuard + IdentityClientService', ({ module }) => {
      const providers = getModuleProviders(module);
      expect(providers).toContain(AcademicAggregatesStaffOnlyGuard);
      expect(providers).toContain(IdentityClientService);
    });

    it('ApprovalsModule provides the inbox, its identity leave reader and the staff-only guard (#1601)', () => {
      const providers = getModuleProviders(ApprovalsModule);
      for (const p of [ApprovalsInboxService, IdentityLeaveReader, AcademicAggregatesStaffOnlyGuard, IdentityClientService, DynamoDBClientService]) expect(providers).toContain(p);
      expect(Reflect.getMetadata('imports', ApprovalsModule)).toContain(HttpClientModule);
      for (const p of [ApprovalsNudgesService, MarksLeftService, DataScopeService, AcademicAuditService, StudentLeaveService, ChildTeachersService, GuardianFormsService, FinanceApprovalsReader]) expect(providers).toContain(p);
      expect(Reflect.getMetadata('imports', ApprovalsModule)).toContain(MessagingModule);
    });

    it('DashboardModule imports AttendanceModule for the AttendanceService its opt-in trend and alerts use (#873)', () => {
      expect(Reflect.getMetadata('imports', DashboardModule)).toContain(AttendanceModule);
      expect(Reflect.getMetadata('exports', AttendanceModule)).toContain(AttendanceService);
      expect(Reflect.getMetadata('design:paramtypes', DashboardService)).toContain(AttendanceService);
    });

    it('DashboardModule provides the MarksLeftService its include=marksLeft uses (#1612)', () => {
      expect(getModuleProviders(DashboardModule)).toContain(MarksLeftService);
      expect(Reflect.getMetadata('design:paramtypes', DashboardService)).toContain(MarksLeftService);
      expect(Reflect.getMetadata('design:paramtypes', MarksLeftService)).toEqual([DynamoDBClientService]);
    });
  });

  describe('StudentWriteSchoolGuard wiring (CORE-3.B01)', () => {
    it('StudentsModule.providers contains StudentWriteSchoolGuard + DynamoDBClientService', () => {
      const providers = getModuleProviders(StudentsModule);
      expect(providers).toContain(StudentWriteSchoolGuard);
      expect(providers).toContain(DynamoDBClientService);
    });
  });

  describe('GuardianDirectoryService wiring (CORE-11.B05)', () => {
    it('StudentsModule.providers contains GuardianDirectoryService and what it needs', () => {
      const providers = getModuleProviders(StudentsModule);
      expect(providers).toContain(GuardianDirectoryService);
      expect(providers).toContain(DynamoDBClientService);
      expect(providers).toContain(DataScopeService);
    });
  });
  describe('AdmissionsService wiring (ACAD-5.B08)', () => {
    it('StudentsModule provides AdmissionsService and its own dependencies, and imports EnrollmentModule for EnrollmentService', () => {
      const providers = getModuleProviders(StudentsModule);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(AdmissionsController);
      for (const dep of [AdmissionsService, AcademicAuditService, DynamoDBClientService, DataScopeService, StudentWriteSchoolGuard]) {
        expect(providers).toContain(dep);
      }
      expect(Reflect.getMetadata('design:paramtypes', AdmissionsService)).toEqual(
        expect.arrayContaining([AcademicAuditService, EnrollmentService, DataScopeService, DynamoDBClientService]),
      );
      expect(getModuleProviders(EnrollmentModule)).toContain(EnrollmentService);
      expect(Reflect.getMetadata('exports', EnrollmentModule)).toContain(EnrollmentService);
    });
  });

  describe('RecordAccessService wiring', () => {
    it('StudentsModule provides RecordAccessService, its controller and its dependencies', () => {
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(RecordAccessController);
      expect(getModuleProviders(StudentsModule)).toEqual(expect.arrayContaining([RecordAccessService, DataScopeService, DynamoDBClientService, AcademicAuditService, IdentityClientService]));
    });
  });

  describe('SharedContactsService wiring (ACAD-6.B02)', () => {
    it('StudentsModule provides SharedContactsService, its controller and its dependencies', () => {
      const providers = getModuleProviders(StudentsModule);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(SharedContactsController);
      for (const dep of [SharedContactsService, ContactsService, AcademicAuditService, DynamoDBClientService, DataScopeService, GuardianDirectoryService, IdentityClientService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('design:paramtypes', SharedContactsService)).toEqual([DynamoDBClientService, ContactsService]);
      expect(Reflect.getMetadata('design:paramtypes', ContactsService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, GuardianDirectoryService, IdentityClientService]);
    });

    it('FamiliesModule provides ContactsService and every dependency it injects (#1625)', () => {
      const providers = getModuleProviders(FamiliesModule);
      for (const dep of [FamiliesService, ContactsService, AcademicAuditService, DynamoDBClientService, DataScopeService, GuardianDirectoryService, IdentityClientService]) expect(providers).toContain(dep);
    });
  });

  describe('InquiriesService wiring (#1938)', () => {
    it('StudentsModule provides InquiriesService beside AdmissionsService and registers its controller', () => {
      const providers = getModuleProviders(StudentsModule);
      for (const dep of [InquiriesService, AdmissionsService, DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService]) {
        expect(providers).toContain(dep);
      }
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(InquiriesController);
      expect(Reflect.getMetadata('design:paramtypes', InquiriesService)).toEqual(
        [DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, AdmissionsService],
      );
      expect(providers).toContain(InquiryPublicLinkService);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(PublicInquiriesController);
      expect(Reflect.getMetadata('design:paramtypes', InquiryPublicLinkService)).toEqual(
        [DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService],
      );
      expect(Reflect.getMetadata('design:paramtypes', PublicInquiriesController)).toEqual([InquiryPublicLinkService]);
    });
  });

  describe('ImportMappingsService wiring (ACAD-6.B08)', () => {
    it('StudentsModule provides ImportMappingsService and registers its controller', () => {
      expect(getModuleProviders(StudentsModule)).toContain(ImportMappingsService);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(ImportMappingsController);
      expect(Reflect.getMetadata('design:paramtypes', ImportMappingsService)).toEqual([DynamoDBClientService]);
    });
  });

  describe('ImportUndoService wiring (#1939)', () => {
    it('StudentsModule provides ImportUndoService and every provider it needs', () => {
      const providers = getModuleProviders(StudentsModule);
      expect(providers).toContain(ImportUndoService);
      expect(Reflect.getMetadata('design:paramtypes', ImportUndoService)).toEqual([DynamoDBClientService, IemisImportJobsService, StudentsService, HttpClientService]);
      expect(providers).toEqual(expect.arrayContaining([DynamoDBClientService, IemisImportJobsService, StudentsService]));
      expect(Reflect.getMetadata('imports', StudentsModule)).toContain(HttpClientModule);
    });
  });

  describe('StudentMergeService wiring (ACAD-5.B06)', () => {
    it('StudentsModule provides StudentMergeService and its dependencies', () => {
      const providers = getModuleProviders(StudentsModule);
      for (const dep of [StudentMergeService, AcademicAuditService, DynamoDBClientService, DataScopeService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('design:paramtypes', StudentMergeService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService]);
    });
  });

  describe('StandardsModule wiring (ACAD-8.B01)', () => {
    it('provides ContentStandardsService with its audit writer and registers its controller', () => {
      const providers = getModuleProviders(StandardsModule);
      for (const dep of [ContentStandardsService, DynamoDBClientService, AcademicAuditService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', StandardsModule)).toContain(ContentStandardsController);
      expect(Reflect.getMetadata('design:paramtypes', ContentStandardsService)).toEqual([DynamoDBClientService, AcademicAuditService]);
    });

    it('provides LearningStandardsService and registers its controller (ACAD-8.B02)', () => {
      expect(getModuleProviders(StandardsModule)).toContain(LearningStandardsService);
      expect(Reflect.getMetadata('controllers', StandardsModule)).toContain(LearningStandardsController);
      expect(Reflect.getMetadata('design:paramtypes', LearningStandardsService)).toEqual([DynamoDBClientService, AcademicAuditService, ContentStandardsService]);
    });

    it('provides StandardsImportService and registers its controller (ACAD-8.B03)', () => {
      expect(getModuleProviders(StandardsModule)).toContain(StandardsImportService);
      expect(Reflect.getMetadata('controllers', StandardsModule)).toContain(StandardsImportController);
      expect(Reflect.getMetadata('design:paramtypes', StandardsImportService)).toEqual([DynamoDBClientService, AcademicAuditService, ContentStandardsService, LearningStandardsService]);
    });

    it('provides the course standards migration, and CoursesModule provides the alignment check its service injects (ACAD-8.B04)', () => {
      expect(getModuleProviders(StandardsModule)).toEqual(expect.arrayContaining([CourseStandardsMigrationService, StandardAlignmentService]));
      expect(Reflect.getMetadata('controllers', StandardsModule)).toContain(CourseStandardsMigrationController);
      expect(Reflect.getMetadata('design:paramtypes', StandardAlignmentService)).toEqual([DynamoDBClientService]);
      expect(getModuleProviders(CoursesModule)).toContain(StandardAlignmentService);
      expect(Reflect.getMetadata('design:paramtypes', CoursesService)).toContain(StandardAlignmentService);
    });

    it('provides StandardsCoverageService and the staff-only guard the coverage route uses (ACAD-8.B06)', () => {
      expect(getModuleProviders(StandardsModule)).toEqual(expect.arrayContaining([StandardsCoverageService, AcademicAggregatesStaffOnlyGuard, IdentityClientService]));
      expect(Reflect.getMetadata('design:paramtypes', StandardsCoverageService)).toEqual([DynamoDBClientService, LearningStandardsService]);
      expect(Reflect.getMetadata('design:paramtypes', LearningStandardsController)).toEqual([LearningStandardsService, StandardsCoverageService]);
    });

    it('provides StandardEquivalencesService and registers its controller (ACAD-8.B07)', () => {
      expect(getModuleProviders(StandardsModule)).toContain(StandardEquivalencesService);
      expect(Reflect.getMetadata('controllers', StandardsModule)).toContain(StandardEquivalencesController);
      expect(Reflect.getMetadata('design:paramtypes', StandardEquivalencesService)).toEqual([DynamoDBClientService, AcademicAuditService, LearningStandardsService]);
    });

    it('ClassworkModule provides the attachments service, its storage and its controller (ACAD-8.B08)', () => {
      const providers = getModuleProviders(ClassworkModule);
      expect(providers).toContain(ClassworkAttachmentsService);
      expect(providers).toContainEqual(expect.objectContaining({ provide: AcademicFileStorageService }));
      expect(Reflect.getMetadata('controllers', ClassworkModule)).toContain(ClassworkAttachmentsController);
      expect(Reflect.getMetadata('design:paramtypes', ClassworkAttachmentsService)).toEqual([DynamoDBClientService, DataScopeService, AcademicFileStorageService]);
    });

    it('MessagingModule provides the staff messages service with its scope, audit and identity readers (ACAD-9.B01)', () => {
      const providers = getModuleProviders(MessagingModule);
      for (const dep of [StaffMessagesService, DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, AcademicAggregatesStaffOnlyGuard]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(MessagesController);
      expect(Reflect.getMetadata('design:paramtypes', StaffMessagesService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService]);
    });

    it('MessagingModule provides the fee reminder delivery with its deps and registers its controller (#2359)', () => {
      const providers = getModuleProviders(MessagingModule);
      for (const dep of [FeeReminderDeliveryService, FeeRemindersFlagGuard, FinanceFeeReminderReader, DynamoDBClientService, DataScopeService, SystemMessagesService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(FeeRemindersController);
      expect(Reflect.getMetadata('design:paramtypes', FeeReminderDeliveryService)).toEqual([DynamoDBClientService, DataScopeService, SystemMessagesService, FinanceFeeReminderReader]);
    });

    it('MessagingModule provides the absence texts service and registers its controller (ACAD-9.B02)', () => {
      expect(getModuleProviders(MessagingModule)).toContain(AbsenceTextsService);
      // #1933: the absence send is charged through the SMS wallet, which it injects.
      expect(getModuleProviders(MessagingModule)).toContain(SmsWalletService);
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(GuardianMessagesController);
      // #2373: the identity client reads the school week and attendance mode for the register-final check.
      expect(Reflect.getMetadata('design:paramtypes', AbsenceTextsService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, SmsWalletService, IdentityClientService]);
      expect(getModuleProviders(MessagingModule)).toContain(IdentityClientService);
    });

    it('MessagingModule provides and exports the system messages service, which needs only the table (#1798)', () => {
      expect(getModuleProviders(MessagingModule)).toContain(SystemMessagesService);
      expect(Reflect.getMetadata('exports', MessagingModule)).toContain(SystemMessagesService);
      expect(Reflect.getMetadata('design:paramtypes', SystemMessagesService)).toEqual([DynamoDBClientService]);
    });

    it('MessagingModule registers the invoice and receipt message routes with the readers they need (#2360)', () => {
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(BillingMessagesController);
      expect(getModuleProviders(MessagingModule)).toEqual(expect.arrayContaining([BillingMessagesService, BillingMessagesFlagGuard, FinanceBillingMessageReader, DynamoDBClientService, DataScopeService, SystemMessagesService]));
      expect(Reflect.getMetadata('design:paramtypes', BillingMessagesService)).toEqual([DynamoDBClientService, DataScopeService, SystemMessagesService, FinanceBillingMessageReader]);
    });

    it('MessagingModule registers the preference and push routes with the store they need (#1798)', () => {
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(MessagePrefsController);
      expect(getModuleProviders(MessagingModule)).toEqual(expect.arrayContaining([MessagePrefsService, MessagePrefsFlagGuard, DynamoDBClientService]));
      expect(Reflect.getMetadata('design:paramtypes', MessagePrefsService)).toEqual([DynamoDBClientService]);
      expect(Reflect.getMetadata('design:paramtypes', MessagePrefsController)).toEqual([MessagePrefsService, SystemInboxService, IdentityClientService]);
    });

    it('MessagingModule registers the conversation routes with the readers they need (#1798)', () => {
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(ConversationsController);
      expect(getModuleProviders(MessagingModule)).toEqual(expect.arrayContaining([ConversationsService, ConversationsFlagGuard, SystemInboxService, SystemMessagesService, DynamoDBClientService]));
      expect(Reflect.getMetadata('design:paramtypes', ConversationsService)).toEqual([DynamoDBClientService, SystemInboxService, IdentityClientService, SystemMessagesService, DataScopeService, ChildTeachersService, AcademicAuditService, AcademicFileStorageService]);
      expect(getModuleProviders(MessagingModule)).toContain(ChildTeachersService);
      expect(Reflect.getMetadata('design:paramtypes', ChildTeachersService)).toEqual([DynamoDBClientService, IdentityClientService]);
      expect(Reflect.getMetadata('design:paramtypes', ConversationsController)).toEqual([ConversationsService]);
    });

    it('MessagingModule registers the system inbox routes with the readers they need (#1798)', () => {
      expect(Reflect.getMetadata('controllers', MessagingModule)).toContain(SystemInboxController);
      expect(getModuleProviders(MessagingModule)).toEqual(expect.arrayContaining([SystemInboxService, SystemMessagesFlagGuard]));
      expect(Reflect.getMetadata('design:paramtypes', SystemInboxService)).toEqual([SystemMessagesService, DataScopeService, IdentityClientService]);
    });

    it('TransportModule provides the transport service with its scope, audit, identity and finance readers (#1935)', () => {
      const providers = getModuleProviders(TransportModule);
      for (const dep of [TransportService, FinanceFeeReader, TransportFeesService, DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', TransportModule)).toContain(TransportController);
      expect(Reflect.getMetadata('design:paramtypes', TransportService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, FinanceFeeReader, TransportFeesService, CollectorsService]);
    });

    it('TransportModule provides live bus location with its scope, audit and identity readers (#1935 C4.8)', () => {
      expect(getModuleProviders(TransportModule)).toContain(BusTrackingService);
      expect(Reflect.getMetadata('controllers', TransportModule)).toContain(BusTrackingController);
      expect(Reflect.getMetadata('design:paramtypes', BusTrackingService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, BusAlertsService, SchoolCalendarService, CollectorsService]);
      expect(getModuleProviders(TransportModule)).toContain(TenantMetadataReaderService);
    });

    it('TransportModule provides families\' bus plan changes with scope, audit and identity readers (#2432)', () => {
      expect(getModuleProviders(TransportModule)).toContain(PlanChangesService);
      expect(Reflect.getMetadata('controllers', TransportModule)).toContain(PlanChangesController);
      expect(Reflect.getMetadata('design:paramtypes', PlanChangesService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, CollectorsService]);
    });

    it('TransportModule sends bus alerts through the messaging module\'s system messages (#1935 C4.5)', () => {
      expect(getModuleProviders(TransportModule)).toContain(BusAlertsService);
      expect(Reflect.getMetadata('imports', TransportModule)).toContain(MessagingModule);
      expect(Reflect.getMetadata('design:paramtypes', BusAlertsService)).toEqual([DynamoDBClientService, IdentityClientService, SystemMessagesService]);
    });

    it('LibraryModule provides the library service with its scope, audit and identity readers (#1936)', () => {
      const providers = getModuleProviders(LibraryModule);
      for (const dep of [LibraryService, FinanceInvoiceReader, DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', LibraryModule)).toContain(LibraryController);
      expect(Reflect.getMetadata('design:paramtypes', LibraryService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, FinanceInvoiceReader]);
    });

    it('NoticesModule provides the readers report and reminder with what they inject (#2369)', () => {
      const providers = getModuleProviders(NoticesModule);
      for (const dep of [NoticeReadersService, NoticeAnnouncerService, SystemMessagesService, DynamoDBClientService, DataScopeService, IdentityClientService, AcademicAuditService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', NoticesModule)).toContain(NoticesController);
      expect(Reflect.getMetadata('design:paramtypes', NoticeReadersService)).toEqual([DynamoDBClientService, DataScopeService, IdentityClientService, AcademicAuditService, NoticeAnnouncerService, SystemMessagesService]);
    });

    it('GuardianFormsModule provides the form reminder with what it injects (#2421)', () => {
      const providers = getModuleProviders(GuardianFormsModule);
      for (const dep of [GuardianFormRemindService, GuardianFormsService, SystemMessagesService, DynamoDBClientService, AcademicAuditService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('design:paramtypes', GuardianFormRemindService)).toEqual([GuardianFormsService, DynamoDBClientService, AcademicAuditService, SystemMessagesService]);
    });

    it('ExamSetupPreviewModule provides the read-only preview with its table and identity readers (#1865)', () => {
      const providers = getModuleProviders(ExamSetupPreviewModule);
      for (const dep of [ExamSetupPreviewService, DynamoDBClientService, IdentityClientService, PermissionGuard]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', ExamSetupPreviewModule)).toContain(ExamSetupPreviewController);
      expect(Reflect.getMetadata('design:paramtypes', ExamSetupPreviewService)).toEqual([DynamoDBClientService, IdentityClientService]);
    });

    it('DevicesModule provides the devices service with its scope, audit and identity readers (#1934 follow-up)', () => {
      const providers = getModuleProviders(DevicesModule);
      for (const dep of [DevicesService, DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', DevicesModule)).toContain(DevicesController);
      expect(Reflect.getMetadata('design:paramtypes', DevicesService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService]);
      expect(providers).toContain(DeviceEventsService);
      expect(Reflect.getMetadata('imports', DevicesModule)).toContain(SectionAttendanceModule);
      expect(Reflect.getMetadata('design:paramtypes', DeviceEventsService)).toEqual([DynamoDBClientService, IdentityClientService, SectionAttendanceService]);
    });

    it('AcademicAuditModule provides the audit reader with its scope and registers its controller (ACAD-10.B01)', () => {
      const providers = getModuleProviders(AcademicAuditModule);
      for (const dep of [AcademicAuditReaderService, DynamoDBClientService, DataScopeService, IdentityClientService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('controllers', AcademicAuditModule)).toContain(AcademicAuditController);
      expect(Reflect.getMetadata('design:paramtypes', AcademicAuditReaderService)).toEqual([DynamoDBClientService, DataScopeService]);
    });

    it('AcademicRepairsModule provides the repairs service with its writers and readers, importing sections and students (ACAD-10.B03)', () => {
      const providers = getModuleProviders(AcademicRepairsModule);
      for (const dep of [AcademicRepairsService, StudentMergeService, DynamoDBClientService, DataScopeService, AcademicAuditService, TenantMetadataReaderService]) expect(providers).toContain(dep);
      expect(Reflect.getMetadata('imports', AcademicRepairsModule)).toEqual(expect.arrayContaining([SectionsModule, StudentsModule]));
      expect(Reflect.getMetadata('exports', SectionsModule)).toContain(SectionEnrollmentService);
      expect(Reflect.getMetadata('exports', StudentsModule)).toContain(StudentsService);
      expect(Reflect.getMetadata('controllers', AcademicRepairsModule)).toContain(AcademicRepairsController);
      expect(Reflect.getMetadata('design:paramtypes', AcademicRepairsService)).toEqual([
        DynamoDBClientService, DataScopeService, AcademicAuditService, TenantMetadataReaderService, SectionEnrollmentService, StudentsService, StudentMergeService,
      ]);
    });

    it('RecordDocumentsModule provides every dependency of the staff and school documents service and registers both controllers (#1847)', () => {
      const providers = getModuleProviders(RecordDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', RecordDocumentsService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, IdentityClientService, DocumentObjectStorage, AcademicAuditService]);
      for (const dep of deps) {
        if (dep === DocumentObjectStorage) expect(providers).toContainEqual(expect.objectContaining({ provide: DocumentObjectStorage }));
        else expect(providers).toContain(dep);
      }
      expect(providers).toContain(PermissionGuard);
      expect(Reflect.getMetadata('controllers', RecordDocumentsModule)).toEqual([StaffDocumentsController, SchoolDocumentsController, VehicleDocumentsController]);
    });

    it('IssuedDocumentsModule provides every dependency of the issued certificates service and registers its controller (#1858)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', IssuedDocumentsService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, DocumentObjectStorage, AcademicAuditService, IdentityClientService, DocVerifyIndexService, ResultPapersService, HttpClientService]);
      expect(Reflect.getMetadata('imports', IssuedDocumentsModule)).toContain(HttpClientModule);
      for (const dep of deps.filter((d) => d !== HttpClientService)) {
        if (dep === DocumentObjectStorage) expect(providers).toContainEqual(expect.objectContaining({ provide: DocumentObjectStorage }));
        else expect(providers).toContain(dep);
      }
      expect(providers).toContain(PermissionGuard);
      expect(Reflect.getMetadata('controllers', IssuedDocumentsModule)).toEqual([IssuedDocumentsController, IdCardsController, StaffIdCardsController, AdmitCardsController, SeatPlanController, InvigilationRosterController, ExamRoutineController]);
    });

    it('IssuedDocumentsModule provides every dependency of the classroom grade-sheet batch (#1932)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', GradeSheetBatchService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, IdCardsService, ResultPapersService, IssuedDocumentsService]);
      for (const dep of deps) expect(providers).toContain(dep);
    });

    it('IssuedDocumentsModule provides every dependency of the merged class grade-sheets (#1932)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', GradeSheetMergeService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, IdCardsService, ResultPapersService, DocumentObjectStorage, AcademicAuditService]);
      for (const dep of deps) {
        if (dep === DocumentObjectStorage) expect(providers).toContainEqual(expect.objectContaining({ provide: DocumentObjectStorage }));
        else expect(providers).toContain(dep);
      }
    });

    it('IssuedDocumentsModule provides every dependency of the staff ID cards service (#1777)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', StaffIdCardsService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, IssuedDocumentsService]);
      for (const dep of deps) expect(providers).toContain(dep);
    });

    it('IssuedDocumentsModule provides every dependency of the admit cards service and the timetable it reads (#1782)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', AdmitCardsService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdCardsService, IssuedDocumentsService, ExamProgressService, CardCheckService]);
      for (const dep of [...deps, ...(Reflect.getMetadata('design:paramtypes', ExamProgressService) as unknown[])]) expect(providers).toContain(dep);
    });

    it('IssuedDocumentsModule provides every dependency of the card check codes (#2386)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', CardCheckService);
      expect(deps).toEqual([DynamoDBClientService, DocVerifyIndexService]);
      for (const dep of [CardCheckService, ...deps]) expect(providers).toContain(dep);
    });

    it('IssuedDocumentsModule provides every dependency of the seat plan service (#1782)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', SeatPlanService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, IssuedDocumentsService, ExamProgressService]);
      for (const dep of deps) expect(providers).toContain(dep);
    });

    it('IssuedDocumentsModule provides every dependency of the exam routine service (#2387)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', ExamRoutineService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IssuedDocumentsService, ExamProgressService]);
      for (const dep of [...deps, ExamRoutineService]) expect(providers).toContain(dep);
    });

    it('IssuedDocumentsModule provides every dependency of the invigilation roster service (#1782)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', InvigilationRosterService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService, IssuedDocumentsService, ExamProgressService, StaffIdCardsService]);
      for (const dep of deps) expect(providers).toContain(dep);
    });

    it('IssuedDocumentsModule provides every dependency of the ID cards service (#1858 B6)', () => {
      const providers = getModuleProviders(IssuedDocumentsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', IdCardsService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, DocumentObjectStorage, AcademicAuditService, IdentityClientService, IssuedDocumentsService, CardCheckService]);
      for (const dep of deps) {
        if (dep === DocumentObjectStorage) expect(providers).toContainEqual(expect.objectContaining({ provide: DocumentObjectStorage }));
        else expect(providers).toContain(dep);
      }
    });

    it('CollectorsModule provides every dependency of the collectors service, its photo storage and both controllers (#2431)', () => {
      const providers = getModuleProviders(CollectorsModule);
      const deps: unknown[] = Reflect.getMetadata('design:paramtypes', CollectorsService);
      expect(deps).toEqual([DynamoDBClientService, DataScopeService, IdentityClientService, ResidentialWardensService, AcademicAuditService, DocumentObjectStorage]);
      for (const dep of deps) {
        if (dep === DocumentObjectStorage) expect(providers).toContainEqual(expect.objectContaining({ provide: DocumentObjectStorage }));
        else expect(providers).toContain(dep);
      }
      expect(Reflect.getMetadata('controllers', CollectorsModule)).toEqual([CollectorsController, GateCollectorsController]);
    });

    it('StudentsModule provides the documents service, its storage and its controller (ACAD-8.B09)', () => {
      const providers = getModuleProviders(StudentsModule);
      expect(providers).toContain(StudentDocumentsService);
      expect(providers).toContainEqual(expect.objectContaining({ provide: DocumentObjectStorage }));
      expect(providers).toContain(AcademicAuditService);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(StudentDocumentsController);
      expect(Reflect.getMetadata('design:paramtypes', StudentDocumentsService)).toEqual([DynamoDBClientService, DataScopeService, DocumentObjectStorage, AcademicAuditService]);
      expect(providers).toContain(StudentDocumentPhotoService);
      expect(providers).toContain(StudentSelfPhotoService);
      expect(Reflect.getMetadata('design:paramtypes', StudentSelfPhotoService)).toEqual([DynamoDBClientService, DataScopeService, IdentityClientService, StudentDocumentsService]);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(StudentDocumentPhotoController);
      expect(Reflect.getMetadata('design:paramtypes', StudentDocumentPhotoService)).toEqual([DynamoDBClientService, DataScopeService, DocumentObjectStorage, AcademicAuditService]);
    });

    it('StudentsModule provides the guardian consent service and its controller (#1976)', () => {
      expect(getModuleProviders(StudentsModule)).toContain(GuardianConsentService);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(GuardianConsentController);
      expect(Reflect.getMetadata('design:paramtypes', GuardianConsentService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService]);
    });

    it('StudentsModule provides the bulk scan matcher and its controller (#1846 D5)', () => {
      expect(getModuleProviders(StudentsModule)).toContain(StudentDocumentMatchService);
      expect(Reflect.getMetadata('controllers', StudentsModule)).toContain(StudentDocumentMatchController);
      expect(Reflect.getMetadata('design:paramtypes', StudentDocumentMatchService)).toEqual([DynamoDBClientService, DataScopeService]);
    });

    it('ClassworkModule and ExamsModule provide the alignment check their services inject (ACAD-8.B05)', () => {
      expect(getModuleProviders(ClassworkModule)).toContain(StandardAlignmentService);
      expect(getModuleProviders(ExamsModule)).toContain(StandardAlignmentService);
      expect(Reflect.getMetadata('design:paramtypes', ClassworkService)).toContain(StandardAlignmentService);
      expect(Reflect.getMetadata('design:paramtypes', ExamCoursesService)).toContain(StandardAlignmentService);
    });

    it('IncidentsModule provides its service, the warden authority and the family delivery it injects (#2419)', () => {
      const providers = getModuleProviders(IncidentsModule);
      expect(providers).toEqual(expect.arrayContaining([IncidentsService, ResidentialWardensService, SystemMessagesService, DataScopeService, IdentityClientService, DynamoDBClientService, AcademicAuditService, PermissionGuard]));
      expect(providers).toContainEqual({ provide: RESIDENCE_WARDEN_AUTHORITY, useExisting: ResidentialWardensService });
      expect(Reflect.getMetadata('design:paramtypes', IncidentsService)).toEqual([DynamoDBClientService, DataScopeService, IdentityClientService, ResidentialWardensService, AcademicAuditService, SystemMessagesService]);
    });

    it('ExamsModule provides DataScopeService and its deps for teacher-scoped score entry (B1)', () => {
      expect(getModuleProviders(ExamsModule)).toEqual(expect.arrayContaining([DataScopeService, IdentityClientService, DynamoDBClientService]));
      expect(Reflect.getMetadata('design:paramtypes', ExamScoresService)).toEqual([DynamoDBClientService, AcademicsEventsService, DataScopeService, ScoreSheetsService]);
      // #2380 — the score sheet gate and its audit writer are provided where the score service is.
      expect(getModuleProviders(ExamsModule)).toEqual(expect.arrayContaining([ScoreSheetsService, AcademicAuditService]));
      expect(Reflect.getMetadata('design:paramtypes', ScoreSheetsService)).toEqual([DynamoDBClientService, DataScopeService, AcademicAuditService, IdentityClientService]);
    });
  });
});

// #2401 — the school search checks permission per group, so it declares no PermissionGuard.
describe('AcademicsSearchModule wiring (#2401)', () => {
  it('provides every dependency of AcademicsSearchService and imports the modules that export the rest', () => {
    const providers = getModuleProviders(AcademicsSearchModule);
    expect(providers).toEqual(expect.arrayContaining([AcademicsSearchService, GuardianDirectoryService, DataScopeService, DynamoDBClientService, IdentityClientService]));
    expect(Reflect.getMetadata('imports', AcademicsSearchModule)).toEqual(expect.arrayContaining([StudentsModule, SectionsModule]));
    expect(Reflect.getMetadata('exports', StudentsModule)).toContain(StudentsService);
    expect(Reflect.getMetadata('exports', SectionsModule)).toContain(SectionsService);
    expect(Reflect.getMetadata('design:paramtypes', AcademicsSearchService))
      .toEqual([DataScopeService, IdentityClientService, StudentsService, SectionsService, GuardianDirectoryService]);
  });
});

describe('ClassworkModule due-work wiring (#2679)', () => {
  it('provides what ClassworkDueService asks for', () => {
    const providers = Reflect.getMetadata('providers', ClassworkModule) as unknown[];
    for (const dep of Reflect.getMetadata('design:paramtypes', ClassworkDueService) as unknown[]) expect(providers).toContain(dep);
  });
});

describe('StudentLeaveModule wiring', () => {
  it('provides what StudentLeaveService asks for', () => {
    const providers = Reflect.getMetadata('providers', StudentLeaveModule) as unknown[];
    for (const dep of Reflect.getMetadata('design:paramtypes', StudentLeaveService) as unknown[]) expect(providers).toContain(dep);
  });
});
