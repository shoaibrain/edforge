import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { GuardianFormsController } from './guardian-forms.controller';
import { GuardianFormsService } from './guardian-forms.service';
import { GuardianFormRemindService } from './guardian-form-remind.service';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';

/** #1778 — guardian forms; #2421 the reminder. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [GuardianFormsController],
  providers: [GuardianFormsService, GuardianFormRemindService, SystemMessagesService, DynamoDBClientService, IdentityClientService, PermissionGuard, DataScopeService, AcademicAuditService],
})
export class GuardianFormsModule {}
