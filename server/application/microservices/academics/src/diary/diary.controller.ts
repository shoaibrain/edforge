import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { dateSchema, saveDiaryEntrySchema, type DiaryEntryResponseDto, type DiaryListDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffWrite } from '../common/decorators/section-staff-write.decorator';
import { StrictBody } from '../common/dto/strict-body';
import { DiaryQueryDtoZ, DiarySchoolQueryDtoZ, SaveDiaryEntryDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { DiaryService } from './diary.service';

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

function dateParam(date: string): string {
  if (!dateSchema.safeParse(date).success) throw new BadRequestException({ code: 'DIARY_DATE_INVALID', message: 'The date must be YYYY-MM-DD' });
  return date;
}

/**
 * #1779 — the class daily diary. Reads need `classwork:view` (staff and
 * families); writes need `scheduling:edit` or, as for classwork, a place on the
 * classroom's staff (`@SectionStaffWrite()`). The service then limits writes to
 * the classroom's teachers and school leaders.
 */
@Controller('academics/sections/:sectionId/diary')
@UseGuards(JwtAuthGuard)
export class DiaryController {
  constructor(private readonly diary: DiaryService) {}

  /** GET /academics/sections/:sectionId/diary?schoolId=&from=&to= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async list(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Query() q: DiaryQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<DiaryListDto> {
    return this.diary.list(sectionId, q, contextOf(tenant, req));
  }

  /** PUT /academics/sections/:sectionId/diary/:date?schoolId= */
  @Put(':date')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  @StrictBody(saveDiaryEntrySchema, 'diary.save')
  async save(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('date') date: string,
    @Query() q: DiarySchoolQueryDtoZ,
    @Body() dto: SaveDiaryEntryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<DiaryEntryResponseDto> {
    return this.diary.save(q.schoolId, sectionId, dateParam(date), dto, contextOf(tenant, req));
  }

  /** DELETE /academics/sections/:sectionId/diary/:date?schoolId= */
  @Delete(':date')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  async remove(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('date') date: string,
    @Query() q: DiarySchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.diary.remove(q.schoolId, sectionId, dateParam(date), contextOf(tenant, req));
  }
}
