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
import { CourseStandardsMigrationController } from './course-standards-migration.controller';
import { CourseStandardsMigrationService } from './course-standards-migration.service';
import { StandardAlignmentService } from './standard-alignment.service';
import { StandardsCoverageService } from './standards-coverage.service';
import { StandardEquivalencesController } from './standard-equivalences.controller';
import { StandardEquivalencesService } from './standard-equivalences.service';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';

/** ACAD-S8 (#1255) — curriculum standards. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [ContentStandardsController, LearningStandardsController, StandardsImportController, CourseStandardsMigrationController, StandardEquivalencesController],
  providers: [ContentStandardsService, LearningStandardsService, StandardsImportService, CourseStandardsMigrationService, StandardAlignmentService, StandardsCoverageService, StandardEquivalencesService, AcademicAggregatesStaffOnlyGuard, DynamoDBClientService, AcademicAuditService, IdentityClientService, PermissionGuard],
  exports: [ContentStandardsService, LearningStandardsService, StandardAlignmentService],
})
export class StandardsModule {}
