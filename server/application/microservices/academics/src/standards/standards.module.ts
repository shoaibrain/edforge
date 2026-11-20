import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { IdentityClientService } from '../common/services/identity-client.service';
import { ContentStandardsController } from './content-standards.controller';
import { ContentStandardsService } from './content-standards.service';

/** ACAD-S8 (#1255) — curriculum standards. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [ContentStandardsController],
  providers: [ContentStandardsService, DynamoDBClientService, AcademicAuditService, IdentityClientService, PermissionGuard],
  exports: [ContentStandardsService],
})
export class StandardsModule {}
