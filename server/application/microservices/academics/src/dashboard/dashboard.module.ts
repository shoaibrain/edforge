/**
 * Dashboard Module
 *
 * Aggregated overview endpoint for the Academics dashboard.
 * Combines enrollment summary, active sections count, and
 * today's attendance into a single API call.
 */

import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { MarksLeftService } from './marks-left.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { AttendanceModule } from '../attendance/attendance.module';

@Module({
  imports: [AuthModule, HttpClientModule, AttendanceModule],
  controllers: [DashboardController],
  providers: [
    DashboardService,
    MarksLeftService,
    DynamoDBClientService,
    IdentityClientService,
    DataScopeService,
    PermissionGuard,
    AcademicAggregatesStaffOnlyGuard,
  ],
  exports: [DashboardService],
})
export class DashboardModule {}
