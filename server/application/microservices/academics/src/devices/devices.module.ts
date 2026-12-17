import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';

/** #1934 follow-up — attendance devices (RFID, biometric terminals, QR stations). */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [DevicesController],
  providers: [DevicesService, DynamoDBClientService, AcademicAuditService, DataScopeService, IdentityClientService, PermissionGuard],
})
export class DevicesModule {}
