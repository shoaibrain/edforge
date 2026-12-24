import { Module } from '@nestjs/common';
import { CalendarEventDetailController, CalendarEventRangeController } from './calendar-event-detail.controller';
import { CalendarEventDetailService } from './calendar-event-detail.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RolesService } from '../roles/roles.service';

@Module({
  controllers: [CalendarEventRangeController, CalendarEventDetailController],
  providers: [
    CalendarEventDetailService,
    DynamoDBClientService,
    IdentityEventsService,
    AuditedWriteService,
    PermissionGuard,
    RolesService,
  ],
})
export class CalendarEventDetailModule {}
