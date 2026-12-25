import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  watchListAddSchema, watchListSettingsSchema,
  type WatchListClassCounts, type WatchListResponse, type WatchListSettings,
} from '@aibrains/shared-types';
import { decodeOffset } from '@app/common-utils';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { WatchListAddDtoZ, WatchListSettingsDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { WatchListService } from './watch-list.service';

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

function required(schoolId: string | undefined): string {
  if (!schoolId) throw new BadRequestException('schoolId is required');
  return schoolId;
}

/**
 * #2499 — the counselor's watch list. `students:view` on every route, because
 * a Counselor holds no write on students; the service decides who reads and
 * who changes it.
 */
@Controller('academics/watch-list')
@UseGuards(JwtAuthGuard)
export class WatchListController {
  constructor(private readonly watchList: WatchListService) {}

  /** GET /academics/watch-list?schoolId=&sectionId=&limit=&cursor= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  list(
    @Query('schoolId') schoolId: string,
    @Query('sectionId') sectionId: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<WatchListResponse> {
    const pageSize = Math.min(Math.max(parseInt(limit || '50', 10) || 50, 1), 200);
    return this.watchList.list(required(schoolId), { sectionId, limit: pageSize, offset: decodeOffset(cursor, 'offset') }, contextOf(tenant, req));
  }

  /** GET /academics/watch-list/class-counts?schoolId= */
  @Get('class-counts')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  classCounts(@Query('schoolId') schoolId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<WatchListClassCounts> {
    return this.watchList.classCounts(required(schoolId), contextOf(tenant, req));
  }

  /** GET /academics/watch-list/settings?schoolId= */
  @Get('settings')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  getSettings(@Query('schoolId') schoolId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<WatchListSettings> {
    return this.watchList.getSettings(required(schoolId), contextOf(tenant, req));
  }

  /** PUT /academics/watch-list/settings?schoolId= */
  @Put('settings')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(watchListSettingsSchema, 'watchList.settings')
  putSettings(
    @Query('schoolId') schoolId: string,
    @Body() dto: WatchListSettingsDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<WatchListSettings> {
    return this.watchList.putSettings(required(schoolId), dto, contextOf(tenant, req));
  }

  /** PUT /academics/watch-list/students/:studentId */
  @Put('students/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(watchListAddSchema, 'watchList.add')
  add(
    @Param('studentId') studentId: string,
    @Body() dto: WatchListAddDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ studentId: string; addedAt: string }> {
    return this.watchList.add(dto.schoolId, studentId, contextOf(tenant, req));
  }

  /** DELETE /academics/watch-list/students/:studentId?schoolId= */
  @Delete('students/:studentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async remove(
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.watchList.remove(required(schoolId), studentId, contextOf(tenant, req));
  }
}
