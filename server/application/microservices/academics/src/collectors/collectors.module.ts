import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { CollectorsController, GateCollectorsController } from './collectors.controller';
import { CollectorsService } from './collectors.service';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { DocumentObjectStorage } from '@app/common-utils';
import { AcademicFileStorageService } from '../common/services/academic-file-storage.service';

/** #2431 — collectors and never-hand-to. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [CollectorsController, GateCollectorsController],
  providers: [
    CollectorsService, ResidentialWardensService, DynamoDBClientService, IdentityClientService, PermissionGuard, DataScopeService, AcademicAuditService,
    { provide: DocumentObjectStorage, useFactory: () => new DocumentObjectStorage(AcademicFileStorageService.vendedClient) },
  ],
  exports: [CollectorsService],
})
export class CollectorsModule {}
