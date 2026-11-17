/**
 * Enrollment Module
 */

import { Module } from '@nestjs/common';
import { EnrollmentController } from './enrollment.controller';
import { EnrollmentService } from './enrollment.service';
import { StudentSchoolAssociationController } from './student-school-association.controller';
import { EnrollmentTypesInternalController } from './enrollment-types.internal.controller';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { EnrollmentExportGuard } from './enrollment-export.guard';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';

import { AcademicsInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [EnrollmentController, StudentSchoolAssociationController, EnrollmentTypesInternalController],
  providers: [EnrollmentService, DynamoDBClientService, IdentityClientService, DataScopeService, AcademicsEventsService, PermissionGuard, EnrollmentExportGuard, AcademicsInternalClaimTenantGuard],
  exports: [EnrollmentService],
})
export class EnrollmentModule {}

