import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { CollectionNotesController } from './collection-notes.controller';
import { CollectionNotesService } from './collection-notes.service';
import { FeeRemindersController } from './fee-reminders.controller';
import { FeeRemindersService } from './fee-reminders.service';
import { FeeReminderMessagingClient } from './fee-reminder-messaging';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [CollectionNotesController, FeeRemindersController],
  providers: [CollectionNotesService, FeeRemindersService, FeeReminderMessagingClient, DynamoDBClientService, IdentityClientService, PermissionGuard, FinanceStaffGuard],
})
export class CollectionNotesModule {}
