import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { LibraryController } from './library.controller';
import { LibraryService } from './library.service';
import { FinanceInvoiceReader } from './finance-invoice-reader';

/** #1936 (C5) — the school library. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [LibraryController],
  providers: [LibraryService, FinanceInvoiceReader, DynamoDBClientService, AcademicAuditService, DataScopeService, IdentityClientService, PermissionGuard],
})
export class LibraryModule {}
