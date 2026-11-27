import { Module } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';
import { StaffAttendanceController } from './staff-attendance.controller';
import { StaffAttendanceService } from './staff-attendance.service';

@Module({
  controllers: [StaffAttendanceController],
  providers: [StaffAttendanceService, DynamoDBClientService, StaffReadGuard, StaffReadScopeService, StaffRecordScopeGuard],
})
export class StaffAttendanceModule {}
