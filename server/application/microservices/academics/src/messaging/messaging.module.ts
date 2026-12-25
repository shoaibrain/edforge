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
import { SystemInboxService } from './system/system-inbox.service';
import { SystemInboxController } from './system/system-inbox.controller';
import { SystemMessagesFlagGuard } from './system/system-messages-flag.guard';
import { BillingMessagesController } from './billing-messages/billing-messages.controller';
import { BillingMessagesService } from './billing-messages/billing-messages.service';
import { FinanceBillingMessageReader } from './billing-messages/finance-billing-message-reader';
import { BillingMessagesFlagGuard } from './billing-messages/billing-messages-flag.guard';
import { MessagePrefsService } from './prefs/message-prefs.service';
import { MessagePrefsController } from './prefs/message-prefs.controller';
import { MessagePrefsFlagGuard } from './prefs/message-prefs-flag.guard';
import { AcademicFileStorageService } from '../common/services/academic-file-storage.service';
import { ConversationsController } from './conversations/conversations.controller';
import { ConversationsService } from './conversations/conversations.service';
import { ConversationsFlagGuard } from './conversations/conversations-flag.guard';
import { ChildTeachersService } from './conversations/child-teachers.service';

import { TestSinkController } from './push/test-sink.controller';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { WhatsappQueueController } from './whatsapp/whatsapp-queue.controller';
import { WhatsappQueueService } from './whatsapp/whatsapp-queue.service';
import { WhatsappQueueFlagGuard } from './whatsapp/whatsapp-queue-flag.guard';
import { AbsenceAutoNoticeController } from './absence-notices/absence-auto-notice.controller';
import { AbsenceAutoNoticeSettingsService } from './absence-notices/absence-auto-notice-settings.service';
import { FeeRemindersController } from './fee-reminders/fee-reminders.controller';
import { FeeReminderDeliveryService } from './fee-reminders/fee-reminders.service';
import { FeeRemindersFlagGuard } from './fee-reminders/fee-reminders-flag.guard';
import { FinanceFeeReminderReader } from './fee-reminders/finance-fee-reminder-reader';

/** ACAD-S9 (#1251) — messaging. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [MessagesController, GuardianMessagesController, SystemInboxController, MessagePrefsController, ConversationsController, WhatsappQueueController, TestSinkController, FeeRemindersController, BillingMessagesController, AbsenceAutoNoticeController],
  providers: [TenantMetadataReaderService, WhatsappQueueService, WhatsappQueueFlagGuard, { provide: AcademicFileStorageService, useFactory: () => new AcademicFileStorageService() }, ConversationsService, ChildTeachersService, ConversationsFlagGuard, MessagePrefsService, MessagePrefsFlagGuard, SystemMessagesService, SystemInboxService, SystemMessagesFlagGuard, StaffMessagesService, AbsenceTextsService, SmsWalletService, DynamoDBClientService, AcademicAuditService, DataScopeService, IdentityClientService, PermissionGuard, AcademicAggregatesStaffOnlyGuard, AbsenceTextsFlagGuard, FeeReminderDeliveryService, FeeRemindersFlagGuard, FinanceFeeReminderReader, BillingMessagesService, FinanceBillingMessageReader, BillingMessagesFlagGuard, AbsenceAutoNoticeSettingsService],
  // #1798 — other modules (Today nudges, bus alerts) send through it.
  exports: [SystemMessagesService],
})
export class MessagingModule {}
