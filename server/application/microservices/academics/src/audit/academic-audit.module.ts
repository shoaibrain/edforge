import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAuditAccessGuard } from './academic-audit-access.guard';
import { AcademicAuditController } from './academic-audit.controller';
import { AcademicAuditReaderService } from './academic-audit-reader.service';

/** ACAD-10.B01 — the academic audit read. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [AcademicAuditController],
  providers: [AcademicAuditReaderService, DynamoDBClientService, DataScopeService, IdentityClientService, PermissionGuard, AcademicAuditAccessGuard],
})
export class AcademicAuditModule {}
