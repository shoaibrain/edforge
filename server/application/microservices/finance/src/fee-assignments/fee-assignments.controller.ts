import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantCredentials } from '@app/auth';
import type { BulkStudentFeeAssignmentResult, StudentFeeAssignment } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { BulkStudentFeeAssignmentDtoZ } from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';
import { FeeAssignmentsService, type AssignmentListStatus } from './fee-assignments.service';

type TenantClaims = Parameters<typeof buildRequestContext>[0];

function listStatus(value: string | undefined): AssignmentListStatus {
  if (value === undefined || value === '') return 'active';
  if (value === 'active' || value === 'ended' || value === 'all') return value;
  throw new BadRequestException('status must be one of active, ended, all');
}

/**
 * #1589 — the students an opt-in fee bills. Finance staff only, reads
 * included: Parent and Student hold billing:view, and this is a roster.
 */
@Controller('finance/schools/:schoolId/fee-structures/:feeStructureId/assignments')
@UseGuards(JwtAuthGuard)
export class FeeAssignmentsController {
  constructor(private readonly feeAssignmentsService: FeeAssignmentsService) {}

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Param('feeStructureId') feeStructureId: string,
    @Query('status') status: string | undefined,
    @TenantCredentials() tenant: TenantClaims,
    @Req() req: Request,
  ): Promise<{ items: StudentFeeAssignment[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeAssignmentsService.listForFee(schoolId, feeStructureId, listStatus(status), context);
  }

  /** Assigning again, or ending an ended assignment, changes nothing, so a retry is safe. */
  @Post('bulk')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async bulk(
    @Param('schoolId') schoolId: string,
    @Param('feeStructureId') feeStructureId: string,
    @Body() dto: BulkStudentFeeAssignmentDtoZ,
    @TenantCredentials() tenant: TenantClaims,
    @Req() req: Request,
  ): Promise<BulkStudentFeeAssignmentResult> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeAssignmentsService.bulk(schoolId, feeStructureId, dto, context);
  }

  @Delete(':studentId')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async end(
    @Param('schoolId') schoolId: string,
    @Param('feeStructureId') feeStructureId: string,
    @Param('studentId') studentId: string,
    @TenantCredentials() tenant: TenantClaims,
    @Req() req: Request,
  ): Promise<StudentFeeAssignment> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeAssignmentsService.end(schoolId, feeStructureId, studentId, context);
  }
}

@Controller('finance/schools/:schoolId/students/:studentId/fee-assignments')
@UseGuards(JwtAuthGuard)
export class StudentFeeAssignmentsController {
  constructor(private readonly feeAssignmentsService: FeeAssignmentsService) {}

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async listForStudent(
    @Param('schoolId') schoolId: string,
    @Param('studentId') studentId: string,
    @Query('status') status: string | undefined,
    @TenantCredentials() tenant: TenantClaims,
    @Req() req: Request,
  ): Promise<{ items: StudentFeeAssignment[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.feeAssignmentsService.listForStudent(schoolId, studentId, listStatus(status), context);
  }
}
