import { Module } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';
import { StaffModule } from '../staff/staff.module';
import { LeaveModule } from '../leave/leave.module';
import { StaffAttendanceController } from './staff-attendance.controller';
import { StaffAttendanceService } from './staff-attendance.service';

@Module({
  imports: [StaffModule, LeaveModule],
  controllers: [StaffAttendanceController],
  providers: [StaffAttendanceService, DynamoDBClientService, StaffReadGuard, StaffReadScopeService, StaffRecordScopeGuard],
})
export class StaffAttendanceModule {}
