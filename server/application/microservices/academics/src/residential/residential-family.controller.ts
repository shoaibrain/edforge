/** The student's and guardians' side of the residence; see the service for who may call. */
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { FamilyResidentialPass, StudentRoomResponse } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FamilyLeaveAgreementDtoZ, FamilyResidentialLeaveDtoZ } from '../common/dto/zod-dtos';
import { contextOf } from './residential.controller';
import { ResidentialFamilyService } from './residential-family.service';

@Controller('academics/schools/:schoolId/residential/students/:studentId')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ResidentialFamilyController {
  constructor(private readonly family: ResidentialFamilyService) {}

  @Get('room')
  @RequirePermission({ resource: 'students', action: 'view' })
  room(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('studentId', ParseUUIDPipe) studentId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StudentRoomResponse> {
    return this.family.room(schoolId, studentId, contextOf(tenant, req));
  }

  @Post('leave-requests')
  @RequirePermission({ resource: 'students', action: 'view' })
  ask(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('studentId', ParseUUIDPipe) studentId: string, @Body() dto: FamilyResidentialLeaveDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyResidentialPass> {
    return this.family.ask(schoolId, studentId, dto, contextOf(tenant, req));
  }

  @Post('leave-requests/:leaveId/agreement')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'view' })
  agree(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('studentId', ParseUUIDPipe) studentId: string, @Param('leaveId', ParseUUIDPipe) leaveId: string, @Body() dto: FamilyLeaveAgreementDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyResidentialPass> {
    return this.family.agree(schoolId, studentId, leaveId, dto, contextOf(tenant, req));
  }

  @Post('leave-requests/:leaveId/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'view' })
  withdraw(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('studentId', ParseUUIDPipe) studentId: string, @Param('leaveId', ParseUUIDPipe) leaveId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyResidentialPass> {
    return this.family.withdraw(schoolId, studentId, leaveId, contextOf(tenant, req));
  }
}
