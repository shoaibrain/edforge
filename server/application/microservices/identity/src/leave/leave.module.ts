/**
 * Leave Module - Identity Service
 * 
 * Provides staff leave request management with approval workflow.
 */

import { Module } from '@nestjs/common';
import { LeaveService } from './leave.service';
import { LeaveController, SchoolLeaveController } from './leave.controller';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';

import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';

@Module({
  controllers: [LeaveController, SchoolLeaveController],
  providers: [LeaveService, DynamoDBClientService, IdentityEventsService, StaffReadGuard, StaffReadScopeService, StaffRecordScopeGuard],
  exports: [LeaveService],
})
export class LeaveModule {}
