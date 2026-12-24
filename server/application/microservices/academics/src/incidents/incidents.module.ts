import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { IncidentsController } from './incidents.controller';
import { IncidentsService } from './incidents.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { RESIDENCE_WARDEN_AUTHORITY } from '../common/decorators/residence-warden-access.decorator';

/** #2419 — incidents and what the family was told. Wardens come from the residential rules. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [IncidentsController],
  providers: [
    IncidentsService, ResidentialWardensService, { provide: RESIDENCE_WARDEN_AUTHORITY, useExisting: ResidentialWardensService },
    SystemMessagesService, DynamoDBClientService, IdentityClientService, DataScopeService, AcademicAuditService, PermissionGuard,
  ],
})
export class IncidentsModule {}
