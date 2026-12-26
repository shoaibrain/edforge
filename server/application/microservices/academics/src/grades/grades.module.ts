/**
 * Grades Module
 *
 * Provides grading functionality: grading policies, grade recording,
 * grade calculation, and GPA computation.
 */

import { Module, forwardRef } from '@nestjs/common';
import { GradingPolicyController } from './grading-policy.controller';
import { GradingPolicyService } from './grading-policy.service';
import { GradesService } from './grades.service';
import { GradesController } from './grades.controller';
import { ScoreSharesController } from './score-shares.controller';
import { ScoreSharesService } from './score-shares.service';
import { GpaCalculatorService } from './gpa-calculator.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { SectionsModule } from '../sections/sections.module';

@Module({
  imports: [
    AuthModule,
    HttpClientModule,
    forwardRef(() => SectionsModule),
  ],
  controllers: [GradingPolicyController, GradesController, ScoreSharesController],
  providers: [
    GradingPolicyService,
    GradesService,
    GpaCalculatorService,
    ScoreSharesService,
    DynamoDBClientService,
    AcademicsEventsService,
    IdentityClientService,
    PermissionGuard,
    SectionStaffAuthorityService,
    DataScopeService,
    AcademicAuditService,
  ],
  exports: [GradingPolicyService, GradesService, GpaCalculatorService],
})
export class GradesModule {}
