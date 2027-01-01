import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { CollectorsModule } from '../collectors/collectors.module';
import { ResidentialController } from './residential.controller';
import { ResidentialLeaveService } from './residential-leave.service';
import { ResidentialService } from './residential.service';
import { ResidentialFamilyController } from './residential-family.controller';
import { ResidentialFamilyService } from './residential-family.service';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { ResidentialFeesService } from './residential-fees.service';
import { ResidentialRollCallController } from './residential-roll-call.controller';
import { ResidentialRollCallService } from './residential-roll-call.service';
import { ResidentialDiningController } from './residential-dining.controller';
import { ResidentialDiningService } from './residential-dining.service';
import { ResidentialWardensService } from './residential-wardens.service';
import { RESIDENCE_WARDEN_AUTHORITY } from '../common/decorators/residence-warden-access.decorator';

/** #1947 — residences, rooms and beds, dated residencies, leaves of absence, hostel fees, roll call, dining and wardens. */
@Module({
  imports: [AuthModule, HttpClientModule, CollectorsModule],
  controllers: [ResidentialController, ResidentialRollCallController, ResidentialDiningController, ResidentialFamilyController],
  providers: [ResidentialService, ResidentialWardensService, { provide: RESIDENCE_WARDEN_AUTHORITY, useExisting: ResidentialWardensService }, ResidentialLeaveService, ResidentialFeesService, ResidentialRollCallService, ResidentialDiningService, ResidentialFamilyService, SystemMessagesService, DynamoDBClientService, IdentityClientService, DataScopeService, AcademicAuditService, PermissionGuard],
})
export class ResidentialModule {}
