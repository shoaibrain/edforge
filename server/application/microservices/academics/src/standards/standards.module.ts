import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { IdentityClientService } from '../common/services/identity-client.service';
import { ContentStandardsController } from './content-standards.controller';
import { ContentStandardsService } from './content-standards.service';
import { LearningStandardsController } from './learning-standards.controller';
import { LearningStandardsService } from './learning-standards.service';
import { StandardsImportController } from './standards-import.controller';
import { StandardsImportService } from './standards-import.service';

/** ACAD-S8 (#1255) — curriculum standards. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [ContentStandardsController, LearningStandardsController, StandardsImportController],
  providers: [ContentStandardsService, LearningStandardsService, StandardsImportService, DynamoDBClientService, AcademicAuditService, IdentityClientService, PermissionGuard],
  exports: [ContentStandardsService, LearningStandardsService],
})
export class StandardsModule {}
