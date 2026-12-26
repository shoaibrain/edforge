/**
 * Students Module
 * 
 * Provides student management functionality with event publishing
 * for cross-service communication.
 * 
 * ARCHITECTURE: Uses IdentityClientService for school validation
 */

import { Module, forwardRef } from '@nestjs/common';
import { StudentsController } from './students.controller';
import { StudentsService } from './students.service';
import { StudentIdService } from './student-id.service';
import { IemisImportJobsService } from './iemis-import-jobs.service';
import { IemisImportStagingService } from './iemis-import-staging.service';
import { AcademicsJobsDispatcherService } from './academics-jobs-dispatcher.service';
// Sprint D.2.11 — cross-AY transcript endpoint.
import { StudentTimelineController } from './student-timeline.controller';
import { StudentTimelineService } from './student-timeline.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { StudentDocumentsController } from './student-documents.controller';
import { StudentDocumentsService } from './student-documents.service';
import { StudentDocumentMatchController } from './student-document-match.controller';
import { StudentDocumentMatchService } from './student-document-match.service';
import { StudentDocumentPhotoController } from './student-document-photo.controller';
import { StudentDocumentPhotoService } from './student-document-photo.service';
import { StudentSelfPhotoService } from './student-self-photo.service';
import { GuardianConsentController } from './guardian-consent.controller';
import { GuardianConsentService } from './guardian-consent.service';
import { AcademicFileStorageService } from '../common/services/academic-file-storage.service';
import { DocumentObjectStorage } from '@app/common-utils';
import { IemisAuditLogger } from '../common/services/iemis-audit-logger.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { EnrollmentModule } from '../enrollment/enrollment.module';
import { AttendanceModule } from '../attendance/attendance.module';
import { SectionsModule } from '../sections/sections.module';
import { GradesModule } from '../grades/grades.module';

import { StudentWriteSchoolGuard } from './student-write-school.guard';
import { GuardianDirectoryService } from './guardian-directory';
import { GuardianDirectoryController } from './guardian-directory.controller';
import { AdmissionsController } from './admissions.controller';
import { AdmissionsService } from './admissions.service';
import { InquiriesController } from '../inquiries/inquiries.controller';
import { InquiriesService } from '../inquiries/inquiries.service';
import { InquiryPublicLinkService } from '../inquiries/inquiry-public-link.service';
import { PublicInquiriesController } from '../inquiries/public-inquiries.controller';
import { StudentMergeService } from './student-merge.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { ContactsService } from './contacts/contacts.service';
import { SharedContactsService } from './shared-contacts';
import { SharedContactsController } from './shared-contacts.controller';
import { ImportMappingsService } from './import-mappings';
import { ImportMappingsController } from './import-mappings.controller';
import { PeopleTagsModule } from '../people-tags/people-tags.module';
import { ImportUndoService } from './import-undo.service';
import { RecordAccessController } from './record-access.controller';
import { RecordAccessService } from './record-access.service';

@Module({
  imports: [
    AuthModule,
    HttpClientModule,
    forwardRef(() => EnrollmentModule),
    forwardRef(() => AttendanceModule),
    forwardRef(() => SectionsModule),
    forwardRef(() => GradesModule),
    // #1948 — tag and group filters on the student list.
    PeopleTagsModule,
  ],
  controllers: [StudentsController, StudentTimelineController, GuardianDirectoryController, AdmissionsController, SharedContactsController, ImportMappingsController, StudentDocumentsController, StudentDocumentPhotoController, GuardianConsentController, InquiriesController, PublicInquiriesController, StudentDocumentMatchController, RecordAccessController],
  providers: [
    StudentsService,
    StudentIdService,
    IemisImportJobsService,
    // Cost-redesign C3.11 — IEMIS import hand-off (inline | sqs) and its S3 staging.
    { provide: IemisImportStagingService, useFactory: () => new IemisImportStagingService() },
    { provide: AcademicsJobsDispatcherService, useFactory: (st: IemisImportStagingService) => new AcademicsJobsDispatcherService(st), inject: [IemisImportStagingService] },
    StudentTimelineService,
    ImportUndoService,
    DynamoDBClientService,
    AcademicsEventsService,
    IdentityClientService,
    DataScopeService,
    StudentDocumentsService,
    StudentDocumentMatchService,
    StudentDocumentPhotoService,
    StudentSelfPhotoService,
    GuardianConsentService,
    { provide: DocumentObjectStorage, useFactory: () => new DocumentObjectStorage(AcademicFileStorageService.vendedClient) },
    PermissionGuard,
    StudentWriteSchoolGuard,
    IemisAuditLogger,
    // CORE-11.B05 — the guardian directory.
    GuardianDirectoryService,
    // ACAD-5.B08 — one-call admission.
    AdmissionsService,
    // #1938 (C7) — admissions inquiries; admits through AdmissionsService.
    InquiriesService,
    InquiryPublicLinkService,
    AcademicAuditService,
    // ACAD-5.B06 — merge two records of one child.
    StudentMergeService,
    // ACAD-6.B02 — one guardian shared by siblings.
    SharedContactsService,
    // #1625 — Ed-Fi Contact + StudentContactAssociation.
    ContactsService,
    // ACAD-6.B08 — saved import column mappings.
    ImportMappingsService,
    RecordAccessService,
  ],
  exports: [StudentsService, StudentIdService, IemisImportJobsService, StudentTimelineService, IemisImportStagingService, AcademicsJobsDispatcherService],
})
export class StudentsModule {}
