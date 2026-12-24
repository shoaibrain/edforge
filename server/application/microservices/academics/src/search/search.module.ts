import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { StudentsModule } from '../students/students.module';
import { SectionsModule } from '../sections/sections.module';
import { GuardianDirectoryService } from '../students/guardian-directory';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { AcademicsSearchController } from './search.controller';
import { AcademicsSearchService } from './search.service';

/** #2401 — the school search. Permission is checked per group in the service, so no PermissionGuard. */
@Module({
  imports: [AuthModule, HttpClientModule, StudentsModule, SectionsModule],
  controllers: [AcademicsSearchController],
  providers: [AcademicsSearchService, GuardianDirectoryService, DataScopeService, DynamoDBClientService, IdentityClientService],
})
export class AcademicsSearchModule {}
