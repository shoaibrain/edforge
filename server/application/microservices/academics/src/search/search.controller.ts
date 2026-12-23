import { BadRequestException, Controller, Get, Logger, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { SchoolSearchSwitchGuard } from '@app/common-utils';
import { globalSearchQuerySchema, type GlobalSearchResponseDto } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities';
import { AcademicsSearchService } from './search.service';

/** #2401 — the school search's students, contacts and classes. */
@Controller('academics/schools/:schoolId/search')
@UseGuards(JwtAuthGuard)
export class AcademicsSearchController {
  private readonly logger = new Logger(AcademicsSearchController.name);

  constructor(private readonly searchService: AcademicsSearchService) {}

  /** GET /academics/schools/:schoolId/search?q=&limit= */
  @Get()
  @UseGuards(SchoolSearchSwitchGuard('academics'))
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
    this.logger.log(`GET /academics/schools/${schoolId}/search — limit=${parsed.data.limit}`);
    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
    return this.searchService.search(schoolId, parsed.data, context);
  }
}
