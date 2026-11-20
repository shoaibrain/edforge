import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionsModule } from '../sections/sections.module';
import { StudentsModule } from '../students/students.module';
import { StudentMergeService } from '../students/student-merge.service';
import { AcademicRepairsController } from './academic-repairs.controller';
import { AcademicRepairsService } from './academic-repairs.service';
import { TenantAdminOnlyGuard } from './tenant-admin-only.guard';

/** ACAD-10.B03 — owner-approved repairs (drops through SectionsModule, candidates through StudentsModule). */
@Module({
  imports: [AuthModule, HttpClientModule, SectionsModule, StudentsModule],
  controllers: [AcademicRepairsController],
  providers: [
    AcademicRepairsService, StudentMergeService, DynamoDBClientService, AcademicAuditService, DataScopeService,
    IdentityClientService, TenantMetadataReaderService, PermissionGuard, TenantAdminOnlyGuard,
  ],
})
export class AcademicRepairsModule {}
