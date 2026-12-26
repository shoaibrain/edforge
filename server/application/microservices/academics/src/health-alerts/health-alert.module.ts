import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { HealthAlertController } from './health-alert.controller';
import { HealthAlertService } from './health-alert.service';

/** The nurse's short health alert on a student, read by the staff who look after them. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [HealthAlertController],
  providers: [HealthAlertService, ResidentialWardensService, DynamoDBClientService, AcademicAuditService, AcademicsEventsService, DataScopeService, IdentityClientService, PermissionGuard, TenantMetadataReaderService],
})
export class HealthAlertModule {}
