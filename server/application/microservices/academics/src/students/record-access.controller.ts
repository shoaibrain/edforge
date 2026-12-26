import { Body, Controller, Get, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { RecordAccessService, type RecordAccessView } from './record-access.service';

const querySchema = z.object({ schoolId: z.string().uuid() });
export const setRecordAccessSchema = z.object({ blocked: z.boolean(), reason: z.string().trim().min(3).max(500) });
class RecordAccessQueryDtoZ extends createZodDto(querySchema) {}
class SetRecordAccessDtoZ extends createZodDto(setRecordAccessSchema) {}

@Controller('academics/students/:studentId')
@UseGuards(JwtAuthGuard)
export class RecordAccessController {
  constructor(private readonly recordAccess: RecordAccessService) {}

  @Get('record-access')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async view(
    @Param('studentId') studentId: string,
    @Query() q: RecordAccessQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RecordAccessView> {
    return this.recordAccess.view(q.schoolId, studentId, contextOf(tenant, req));
  }

  @Put('guardians/:guardianId/record-access')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(setRecordAccessSchema, 'students.recordAccess.set')
  async set(
    @Param('studentId') studentId: string,
    @Param('guardianId') guardianId: string,
    @Query() q: RecordAccessQueryDtoZ,
    @Body() dto: SetRecordAccessDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RecordAccessView> {
    return this.recordAccess.set(q.schoolId, studentId, guardianId, { blocked: dto.blocked, reason: dto.reason.trim() }, contextOf(tenant, req));
  }
}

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
