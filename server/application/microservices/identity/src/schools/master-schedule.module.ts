/**
 * Master Schedule Module - Ed-Fi ClassPeriod + Location + BellSchedule
 *
 * Provides ClassPeriod, Location, and BellSchedule management for school
 * master schedule infrastructure. These are school-owned entities
 * referenced by Sections and CourseOfferings in Academics.
 */

import { Module } from '@nestjs/common';
import { ClassPeriodController } from './class-period.controller';
import { LocationController } from './location.controller';
import { BellScheduleController } from './bell-schedule.controller';
import { ClassPeriodService } from './class-period.service';
import { LocationService } from './location.service';
import { BellScheduleService } from './bell-schedule.service';
import { DayRoutineController } from './day-routine.controller';
import { DayRoutineService } from './day-routine.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RolesService } from '../roles/roles.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { AcademicsSectionUsageReaderService } from '../common/services/academics-section-usage-reader.service';

@Module({
  controllers: [
    ClassPeriodController,
    LocationController,
    BellScheduleController,
    DayRoutineController,
  ],
  providers: [
    ClassPeriodService,
    LocationService,
    BellScheduleService,
    DayRoutineService,
    DynamoDBClientService,
    IdentityEventsService,
    // PermissionGuard (+ its RolesService dep) for guard-level @RequirePermission
    // on BellScheduleController. RolesService injects DynamoDBClientService +
    // IdentityEventsService, both already provided above.
    PermissionGuard,
    RolesService,
    // R4B-11 — bell and period writes are audited; a period in use by a
    // section (academics table) is not deleted.
    AuditedWriteService,
    AcademicsSectionUsageReaderService,
  ],
  exports: [
    ClassPeriodService,
    LocationService,
    BellScheduleService,
  ],
})
export class MasterScheduleModule {}
