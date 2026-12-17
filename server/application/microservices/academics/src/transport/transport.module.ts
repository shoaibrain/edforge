import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { TransportController } from './transport.controller';
import { TransportService } from './transport.service';
import { FinanceFeeReader } from './finance-fee-reader';
import { BusTrackingController } from './bus-tracking.controller';
import { BusTrackingService } from './bus-tracking.service';

/** #1935 (C4) — school transport, and live bus location (C4.8). */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [TransportController, BusTrackingController],
  providers: [TransportService, BusTrackingService, FinanceFeeReader, DynamoDBClientService, AcademicAuditService, DataScopeService, IdentityClientService, PermissionGuard],
})
export class TransportModule {}
