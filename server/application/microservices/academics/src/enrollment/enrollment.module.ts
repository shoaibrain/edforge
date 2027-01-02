import { IssuedDocumentsModule } from '../issued-documents/issued-documents.module';
/**
 * Enrollment Module
 */

import { Module } from '@nestjs/common';
import { EnrollmentController } from './enrollment.controller';
import { EnrollmentService } from './enrollment.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { StudentSchoolAssociationController } from './student-school-association.controller';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { EnrollmentExportGuard } from './enrollment-export.guard';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';

@Module({
  imports: [AuthModule, HttpClientModule, IssuedDocumentsModule],
  controllers: [EnrollmentController, StudentSchoolAssociationController],
  providers: [EnrollmentService, TenantMetadataReaderService, AcademicAuditService, DynamoDBClientService, IdentityClientService, DataScopeService, AcademicsEventsService, PermissionGuard, EnrollmentExportGuard],
  exports: [EnrollmentService],
})
export class EnrollmentModule {}

