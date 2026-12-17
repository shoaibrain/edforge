import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { MessagesController } from './messages.controller';
import { StaffMessagesService } from './staff-messages.service';
import { AbsenceTextsFlagGuard } from './absence-texts-flag.guard';
import { GuardianMessagesController } from './guardian-messages.controller';
import { AbsenceTextsService } from './absence-texts.service';
import { SmsWalletService } from './sms-wallet.service';
import { SystemMessagesService } from './system/system-messages.service';

/** ACAD-S9 (#1251) — messaging. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [MessagesController, GuardianMessagesController],
  providers: [SystemMessagesService, StaffMessagesService, AbsenceTextsService, SmsWalletService, DynamoDBClientService, AcademicAuditService, DataScopeService, IdentityClientService, PermissionGuard, AcademicAggregatesStaffOnlyGuard, AbsenceTextsFlagGuard],
  // #1798 — other modules (Today nudges, bus alerts) send through it.
  exports: [SystemMessagesService],
})
export class MessagingModule {}
