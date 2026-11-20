/**
 * Users Module
 * 
 * Provides user management functionality with Cognito integration
 * and event publishing for cross-service communication.
 */

import { Module, forwardRef } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { IdempotencyService } from '../common/services/idempotency.service';
import { AuthModule } from '@app/auth';
import { AuthModule as LocalAuthModule } from '../auth/auth.module';
import { RolesModule } from '../roles/roles.module';
import { StaffModule } from '../staff/staff.module';
import { IdentityAnalyticsEventsModule } from '../common/services/identity-analytics-events.module';

@Module({
  imports: [AuthModule, LocalAuthModule, RolesModule, forwardRef(() => StaffModule), IdentityAnalyticsEventsModule],
  controllers: [UsersController],
  providers: [UsersService, DynamoDBClientService, IdentityEventsService, IdempotencyService],
  exports: [UsersService],
})
export class UsersModule {}
