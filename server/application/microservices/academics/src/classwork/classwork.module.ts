/**
 * Classwork Module
 *
 * Provides classwork item and topic management within class sections.
 * Supports assignments, quizzes, materials, and questions organized by topics.
 */

import { Module } from '@nestjs/common';
import { ClassworkController } from './classwork.controller';
import { ClassworkService } from './classwork.service';
import { ClassworkAttachmentsController } from './classwork-attachments.controller';
import { ClassworkAttachmentsService } from './classwork-attachments.service';
import { AcademicFileStorageService } from '../common/services/academic-file-storage.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { StandardAlignmentService } from '../standards/standard-alignment.service';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';

@Module({
  imports: [
    AuthModule,
    HttpClientModule,
  ],
  controllers: [ClassworkController, ClassworkAttachmentsController],
  providers: [
    ClassworkService,
    DynamoDBClientService,
    AcademicsEventsService,
    IdentityClientService,
    PermissionGuard,
    SectionStaffAuthorityService,
    DataScopeService,
    StandardAlignmentService,
    ClassworkAttachmentsService,
    { provide: AcademicFileStorageService, useFactory: () => new AcademicFileStorageService() },
  ],
  exports: [ClassworkService],
})
export class ClassworkModule {}
