import { Module } from '@nestjs/common';
import { HolidaySeedController } from './holiday-seed.controller';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RolesService } from '../roles/roles.service';

/**
 * Holiday seed lookup — static data table backed by `HOLIDAY_SEEDS`
 * in shared-types. Gated by school-scoped `calendar:view` via PermissionGuard.
 */
@Module({
  controllers: [HolidaySeedController],
  providers: [
    DynamoDBClientService,
    IdentityEventsService,
    PermissionGuard,
    RolesService,
  ],
  exports: [],
})
export class HolidaySeedModule {}
