import { BadRequestException, Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import {
  globalSearchQuerySchema,
  type GlobalSearchResponseDto, type GlobalSearchRowDto, type StaffDirectoryItemDto, type StaffResponseDto,
} from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { SchoolSearchSwitchGuard } from '@app/common-utils';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { RequestContext } from '../common/entities/base.entity';
import { StaffService } from './staff.service';

export function staffRow(s: StaffResponseDto | StaffDirectoryItemDto, schoolId: string): GlobalSearchRowDto {
  const subtitle = [s.title || s.role, s.departmentName].filter((p) => p && p.trim()).join(' · ');
  return {
    id: s.staffId,
    kind: 'staff',
    schoolId,
    title: [s.firstName, s.middleName, s.lastSurname].filter(Boolean).join(' '),
    ...(subtitle && { subtitle }),
    open: { staffId: s.staffId },
  };
}

/**
 * #2401 — the staff part of the school search: the school's staff directory
 * (`GET /schools/:schoolId/staff?search=`) under the same guard, matcher and
 * projection, as search rows with no phone or email.
 */
@Controller('schools/:schoolId/search')
@UseGuards(JwtAuthGuard)
export class SchoolSearchController {
  constructor(
    private readonly staffService: StaffService,
    private readonly staffReadScope: StaffReadScopeService,
  ) {}

  /** GET /schools/:schoolId/search?q=&limit= */
  @Get()
  @UseGuards(SchoolSearchSwitchGuard('identity'), StaffReadGuard)
  async search(
    @Param('schoolId') schoolId: string,
    @Query() raw: Record<string, unknown>,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GlobalSearchResponseDto> {
    const parsed = globalSearchQuerySchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'SEARCH_QUERY_INVALID',
        message: 'q must be 2 to 100 characters and limit 1 to 20',
        meta: { fields: [...new Set(parsed.error.issues.map((i) => String(i.path[0])))] },
      });
    }
    const { q, limit } = parsed.data;
    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
    const page = await this.staffService.listStaffBySchool(schoolId, context, { search: q, limit });
    const items = await this.staffReadScope.view(page.items, context);
    return { schoolId, q, groups: { staff: { items: items.map((s) => staffRow(s, schoolId)), hasMore: page.hasMore } } };
  }
}
