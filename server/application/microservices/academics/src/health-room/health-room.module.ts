import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { HealthRoomController } from './health-room.controller';
import { HealthRoomService } from './health-room.service';
import { HealthMedicineService } from './health-medicine.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SystemMessagesService } from '../messaging/system/system-messages.service';

/** #2384 — health room visits and what the family was told. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [HealthRoomController],
  providers: [HealthRoomService, HealthMedicineService, SystemMessagesService, DynamoDBClientService, IdentityClientService, DataScopeService, AcademicAuditService, PermissionGuard],
})
export class HealthRoomModule {}
