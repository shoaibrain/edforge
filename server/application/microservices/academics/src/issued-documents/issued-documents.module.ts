import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DocumentObjectStorage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AcademicFileStorageService } from '../common/services/academic-file-storage.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { IssuedDocumentsService } from './issued-documents.service';
import { DocVerifyIndexService } from './doc-verify-index.service';
import { ResultPapersService } from './result-papers.service';
import { IssuedDocumentsController } from './issued-documents.controller';
import { IdCardsService } from './id-cards.service';
import { GradeSheetBatchService } from './grade-sheet-batch.service';
import { GradeSheetMergeService } from './grade-sheet-merge.service';
import { AdmitCardsController, IdCardsController, InvigilationRosterController, SeatPlanController, StaffIdCardsController, ExamRoutineController } from './id-cards.controller';
import { InvigilationRosterService } from './invigilation-roster.service';
import { SeatPlanService } from './seat-plan.service';
import { ExamRoutineService } from './exam-routine.service';
import { AdmitCardsService } from './admit-cards.service';
import { ExamProgressService } from '../exams/exam-progress.service';
import { StaffIdCardsService } from './staff-id-cards.service';
import { CardCheckService } from './card-check.service';

/** #1858 B3 + B5 — certificates the school issues for a student; B6 — student ID cards; #1777 staff ID cards; #1782 exam admit cards, seat plans and invigilation rosters; #2387 exam routines. */
@Module({
  imports: [AuthModule, HttpClientModule],
  exports: [IssuedDocumentsService],
  controllers: [IssuedDocumentsController, IdCardsController, StaffIdCardsController, AdmitCardsController, SeatPlanController, InvigilationRosterController, ExamRoutineController],
  providers: [
    IssuedDocumentsService,
    DocVerifyIndexService,
    ResultPapersService,
    IdCardsService,
    GradeSheetBatchService,
    GradeSheetMergeService,
    StaffIdCardsService,
    AdmitCardsService,
    CardCheckService,
    SeatPlanService,
    ExamRoutineService,
    InvigilationRosterService,
    ExamProgressService,
    DynamoDBClientService,
    IdentityClientService,
    DataScopeService,
    AcademicAuditService,
    PermissionGuard,
    { provide: DocumentObjectStorage, useFactory: () => new DocumentObjectStorage(AcademicFileStorageService.vendedClient) },
  ],
})
export class IssuedDocumentsModule {}
