import { forwardRef, Module } from '@nestjs/common';
import { RolloverRunsController } from './rollover-runs.controller';
import { RolloverRunsService } from './rollover-runs.service';
import { AcademicYearsModule } from '../academic-years.module';
import { CalendarBlockModule } from '../../calendar-blocks/calendar-block.module';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../../common/services/audited-write.service';
import { AcademicsTermUsageReaderService } from '../../common/services/academics-term-usage-reader.service';
import { IdentityEventsService } from '../../common/services/identity-events.service';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesService } from '../../roles/roles.service';

/**
 * Year rollover runs (#1944 ROLL-1/2/4). Common services are declared here,
 * not inherited from IdentityModule (see the module-wiring spec).
 */
@Module({
  imports: [forwardRef(() => AcademicYearsModule), forwardRef(() => CalendarBlockModule)],
  controllers: [RolloverRunsController],
  providers: [
    RolloverRunsService,
    DynamoDBClientService,
    AuditedWriteService,
    AcademicsTermUsageReaderService,
    IdentityEventsService,
    PermissionGuard,
    RolesService,
  ],
})
export class RolloverRunsModule {}
