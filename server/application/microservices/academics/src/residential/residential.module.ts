import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ResidentialController } from './residential.controller';
import { ResidentialLeaveService } from './residential-leave.service';
import { ResidentialService } from './residential.service';
import { ResidentialFeesService } from './residential-fees.service';
import { ResidentialRollCallController } from './residential-roll-call.controller';
import { ResidentialRollCallService } from './residential-roll-call.service';

/** #1947 — residences, rooms and beds, dated residencies, and leaves of absence. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [ResidentialController, ResidentialRollCallController],
  providers: [ResidentialService, ResidentialLeaveService, ResidentialFeesService, ResidentialRollCallService, DynamoDBClientService, IdentityClientService, DataScopeService, AcademicAuditService, PermissionGuard],
})
export class ResidentialModule {}
