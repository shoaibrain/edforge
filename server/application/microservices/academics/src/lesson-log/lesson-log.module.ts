import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { LessonCoverageController, LessonLogController } from './lesson-log.controller';
import { LessonLogService } from './lesson-log.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';

/** #1779 — the lesson plan and syllabus-coverage log. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [LessonLogController, LessonCoverageController],
  providers: [LessonLogService, DynamoDBClientService, IdentityClientService, PermissionGuard, SectionStaffAuthorityService, DataScopeService, AcademicAuditService],
})
export class LessonLogModule {}
