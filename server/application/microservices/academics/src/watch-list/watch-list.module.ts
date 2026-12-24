import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { AttendanceModule } from '../attendance/attendance.module';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { WatchListController } from './watch-list.controller';
import { WatchListService } from './watch-list.service';

/** #2499 — the counselor's watch list; see __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule, AttendanceModule],
  controllers: [WatchListController],
  providers: [WatchListService, DynamoDBClientService, IdentityClientService, PermissionGuard, DataScopeService, AcademicAuditService],
})
export class WatchListModule {}
