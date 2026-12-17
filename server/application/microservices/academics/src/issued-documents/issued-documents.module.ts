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
import { IssuedDocumentsController } from './issued-documents.controller';

/** #1858 B3 + B5 — certificates the school issues for a student. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [IssuedDocumentsController],
  providers: [
    IssuedDocumentsService,
    DynamoDBClientService,
    IdentityClientService,
    DataScopeService,
    AcademicAuditService,
    PermissionGuard,
    { provide: DocumentObjectStorage, useFactory: () => new DocumentObjectStorage(AcademicFileStorageService.vendedClient) },
  ],
})
export class IssuedDocumentsModule {}
