import { Module, forwardRef } from '@nestjs/common';
import { CalendarEventDetailController, CalendarEventRangeController } from './calendar-event-detail.controller';
import { CalendarEventDetailService } from './calendar-event-detail.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RolesService } from '../roles/roles.service';
import { IdempotencyService } from '../common/services/idempotency.service';
import { CalendarModule } from '../schools/calendar.module';
import { AcademicsSectionUsageReaderService } from '../common/services/academics-section-usage-reader.service';

@Module({
  imports: [forwardRef(() => CalendarModule)],
  controllers: [CalendarEventRangeController, CalendarEventDetailController],
  providers: [
    CalendarEventDetailService,
    AcademicsSectionUsageReaderService,
    DynamoDBClientService,
    IdentityEventsService,
    AuditedWriteService,
    PermissionGuard,
    RolesService,
    IdempotencyService,
  ],
})
export class CalendarEventDetailModule {}
