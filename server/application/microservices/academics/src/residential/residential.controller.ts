/**
 * #1947 — residential life under `/academics/schools/:schoolId/...`. The
 * guard asks for students:view or students:edit; the service then allows
 * only the school administration with whole-school access, behind
 * `acadResidential`.
 */
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { ResidenceOccupancyResponseDto, ResidenceResponseDto, ResidencyResponseDto } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities/base.entity';
import {
  CreateResidenceDtoZ,
  EndResidencyDtoZ,
  ListResidenciesQueryDtoZ,
  MoveResidencyDtoZ,
  SaveResidenceRoomDtoZ,
  StartResidencyDtoZ,
  UpdateResidenceDtoZ,
} from '../common/dto/zod-dtos';
import { ResidentialService } from './residential.service';

function contextOf(tenant: TenantContext, req: Request): RequestContext {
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
  constructor(private readonly residential: ResidentialService) {}

  @Get('residences')
  @RequirePermission({ resource: 'students', action: 'view' })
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
  occupancy(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residenceId', ParseUUIDPipe) residenceId: string,
    @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<ResidenceOccupancyResponseDto> {
    return this.residential.occupancy(schoolId, residenceId, contextOf(tenant, req));
  }

  @Get('residencies')
  @RequirePermission({ resource: 'students', action: 'view' })
  listResidencies(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Query() query: ListResidenciesQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ResidencyResponseDto[]> {
    return this.residential.listResidencies(schoolId, query, contextOf(tenant, req));
  }

  @Post('residencies')
  @RequirePermission({ resource: 'students', action: 'edit' })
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
}
