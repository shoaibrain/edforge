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
import { TransportFeesService } from './transport-fees.service';
import { BusAlertsService } from './bus-alerts.service';
import { PlanChangesController } from './plan-changes.controller';
import { PlanChangesService } from './plan-changes.service';
import { TransportRulesService } from './transport-rules.service';
import { MissingController } from './missing.controller';
import { MissingService } from './missing.service';
import { MessagingModule } from '../messaging/messaging.module';
import { CollectorsModule } from '../collectors/collectors.module';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';

/** #1935 (C4) — school transport, and live bus location (C4.8) with guardian alerts (C4.5), and families' plan changes (#2432). */
@Module({
  imports: [CollectorsModule, AuthModule, HttpClientModule, MessagingModule],
  controllers: [TransportController, BusTrackingController, PlanChangesController, MissingController],
  providers: [TransportService, BusTrackingService, PlanChangesService, TransportRulesService, BusAlertsService, FinanceFeeReader, TransportFeesService, DynamoDBClientService, AcademicAuditService, DataScopeService, IdentityClientService, PermissionGuard, SchoolCalendarService, TenantMetadataReaderService, MissingService],
})
export class TransportModule {}
