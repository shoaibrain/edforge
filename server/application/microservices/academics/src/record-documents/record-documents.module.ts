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
import { RecordDocumentsService } from './record-documents.service';
import { SchoolDocumentsController, StaffDocumentsController, VehicleDocumentsController } from './record-documents.controller';

/** #1847 (D6) — staff, school and vehicle documents with expiry dates. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [StaffDocumentsController, SchoolDocumentsController, VehicleDocumentsController],
  providers: [
    RecordDocumentsService,
    DynamoDBClientService,
    IdentityClientService,
    DataScopeService,
    AcademicAuditService,
    PermissionGuard,
    { provide: DocumentObjectStorage, useFactory: () => new DocumentObjectStorage(AcademicFileStorageService.vendedClient) },
  ],
})
export class RecordDocumentsModule {}
