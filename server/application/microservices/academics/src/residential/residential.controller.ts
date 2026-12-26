/**
 * #1947 — residential life under `/academics/schools/:schoolId/...`. The
 * guard asks for students:view or students:edit; the service then allows
 * only the school administration with whole-school access, behind
 * `acadResidential`.
 */
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { HostelFeePreviewResponseDto, ResidenceOccupancyResponseDto, ResidenceResponseDto, ResidencyResponseDto, ResidentialLeaveResponseDto } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ResidenceWardenAccess } from '../common/decorators/residence-warden-access.decorator';
import type { RequestContext } from '../common/entities/base.entity';
import {
  CancelResidentialLeaveDtoZ,
  CreateResidenceDtoZ,
  CreateResidentialLeaveDtoZ,
  DecideResidentialLeaveDtoZ,
  ExtendResidentialLeaveDtoZ,
  ListResidentialLeavesQueryDtoZ,
  ResidentialLeaveMovementDtoZ,
  ResidentialLeaveExitDtoZ,
  EndResidencyDtoZ,
  HostelFeePreviewQueryDtoZ,
  ListResidenciesQueryDtoZ,
  MoveResidencyDtoZ,
  SaveResidenceRoomDtoZ,
  StartResidencyDtoZ,
  UpdateResidenceDtoZ,
} from '../common/dto/zod-dtos';
import { ResidentialLeaveService } from './residential-leave.service';
import { ResidentialService } from './residential.service';

export function contextOf(tenant: TenantContext, req: Request): RequestContext {
  return {
    userId: tenant.userId,
    tenantId: tenant.tenantId,
    email: tenant.email,
    emailVerified: tenant.emailVerified,
    role: tenant.globalRole,
    jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    username: tenant.username,
  };
}

@Controller('academics/schools/:schoolId')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ResidentialController {
  constructor(private readonly residential: ResidentialService, private readonly leaves: ResidentialLeaveService) {}

  @Get('residences')
  @RequirePermission({ resource: 'students', action: 'view' })
  @ResidenceWardenAccess()
  listResidences(@Param('schoolId', ParseUUIDPipe) schoolId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidenceResponseDto[]> {
    return this.residential.listResidences(schoolId, contextOf(tenant, req));
  }

  @Post('residences')
  @RequirePermission({ resource: 'students', action: 'edit' })
  createResidence(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Body() dto: CreateResidenceDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidenceResponseDto> {
    return this.residential.createResidence(schoolId, dto, contextOf(tenant, req));
  }

  @Patch('residences/:residenceId')
  @RequirePermission({ resource: 'students', action: 'edit' })
  updateResidence(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residenceId', ParseUUIDPipe) residenceId: string,
    @Body() dto: UpdateResidenceDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidenceResponseDto> {
    return this.residential.updateResidence(schoolId, residenceId, dto, contextOf(tenant, req));
  }

  /** Creates or replaces the room; the client picks the room id. */
  @Put('residences/:residenceId/rooms/:roomId')
  @RequirePermission({ resource: 'students', action: 'edit' })
  saveRoom(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residenceId', ParseUUIDPipe) residenceId: string, @Param('roomId', ParseUUIDPipe) roomId: string,
    @Body() dto: SaveResidenceRoomDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidenceOccupancyResponseDto['rooms'][number]> {
    return this.residential.saveRoom(schoolId, residenceId, roomId, dto, contextOf(tenant, req));
  }

  @Get('residences/:residenceId/occupancy')
  @RequirePermission({ resource: 'students', action: 'view' })
  @ResidenceWardenAccess()
  occupancy(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residenceId', ParseUUIDPipe) residenceId: string,
    @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidenceOccupancyResponseDto> {
    return this.residential.occupancy(schoolId, residenceId, contextOf(tenant, req));
  }

  @Get('residencies')
  @RequirePermission({ resource: 'students', action: 'view' })
  @ResidenceWardenAccess()
  listResidencies(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Query() query: ListResidenciesQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidencyResponseDto[]> {
    return this.residential.listResidencies(schoolId, query, contextOf(tenant, req));
  }

  /** #2391 — a boarder's hostel fee for one billing period, before it is billed. */
  @Get('residential/students/:studentId/hostel-fee-preview')
  @RequirePermission({ resource: 'students', action: 'view' })
  @ResidenceWardenAccess()
  hostelFeePreview(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Query() query: HostelFeePreviewQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<HostelFeePreviewResponseDto> {
    return this.residential.hostelFeePreview(schoolId, studentId, query, contextOf(tenant, req));
  }

  @Post('residencies')
  @RequirePermission({ resource: 'students', action: 'edit' })
  @ResidenceWardenAccess()
  start(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Body() dto: StartResidencyDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidencyResponseDto> {
    return this.residential.start(schoolId, dto, contextOf(tenant, req));
  }

  @Post('residencies/:residencyId/move')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  move(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residencyId', ParseUUIDPipe) residencyId: string,
    @Body() dto: MoveResidencyDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidencyResponseDto> {
    return this.residential.move(schoolId, residencyId, dto, contextOf(tenant, req));
  }

  @Post('residencies/:residencyId/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  end(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residencyId', ParseUUIDPipe) residencyId: string,
    @Body() dto: EndResidencyDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidencyResponseDto> {
    return this.residential.end(schoolId, residencyId, dto, contextOf(tenant, req));
  }

  /** Resends the stay's hostel-fee period to finance when an earlier send failed. */
  @Post('residencies/:residencyId/fee-sync')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  resendFee(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residencyId', ParseUUIDPipe) residencyId: string,
    @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidencyResponseDto> {
    return this.residential.resendFee(schoolId, residencyId, contextOf(tenant, req));
  }

  @Get('residential-leaves')
  @RequirePermission({ resource: 'students', action: 'view' })
  @ResidenceWardenAccess()
  listLeaves(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Query() query: ListResidentialLeavesQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidentialLeaveResponseDto[]> {
    return this.leaves.list(schoolId, query, contextOf(tenant, req));
  }

  @Post('residential-leaves')
  @RequirePermission({ resource: 'students', action: 'edit' })
  requestLeave(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Body() dto: CreateResidentialLeaveDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidentialLeaveResponseDto> {
    return this.leaves.create(schoolId, dto, contextOf(tenant, req));
  }

  @Post('residential-leaves/:leaveId/decide')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @ResidenceWardenAccess()
  decideLeave(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('leaveId', ParseUUIDPipe) leaveId: string,
    @Body() dto: DecideResidentialLeaveDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidentialLeaveResponseDto> {
    return this.leaves.decide(schoolId, leaveId, dto, contextOf(tenant, req));
  }

  @Post('residential-leaves/:leaveId/out')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @ResidenceWardenAccess()
  leaveOut(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('leaveId', ParseUUIDPipe) leaveId: string,
    @Body() dto: ResidentialLeaveExitDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidentialLeaveResponseDto> {
    return this.leaves.markOut(schoolId, leaveId, dto, contextOf(tenant, req));
  }

  @Post('residential-leaves/:leaveId/extend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @ResidenceWardenAccess()
  extendLeave(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('leaveId', ParseUUIDPipe) leaveId: string, @Body() dto: ExtendResidentialLeaveDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidentialLeaveResponseDto> {
    return this.leaves.extend(schoolId, leaveId, dto, contextOf(tenant, req));
  }

  @Post('residential-leaves/:leaveId/return')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @ResidenceWardenAccess()
  leaveReturn(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('leaveId', ParseUUIDPipe) leaveId: string,
    @Body() dto: ResidentialLeaveMovementDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidentialLeaveResponseDto> {
    return this.leaves.markReturned(schoolId, leaveId, dto, contextOf(tenant, req));
  }

  @Post('residential-leaves/:leaveId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  cancelLeave(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('leaveId', ParseUUIDPipe) leaveId: string,
    @Body() dto: CancelResidentialLeaveDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidentialLeaveResponseDto> {
    return this.leaves.cancel(schoolId, leaveId, dto, contextOf(tenant, req));
  }
}
