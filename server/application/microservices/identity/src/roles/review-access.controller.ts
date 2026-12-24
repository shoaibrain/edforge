import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import type { ReviewAccessResponseDto } from '@aibrains/shared-types';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { EndReviewAccessDtoZ, GrantReviewAccessDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { ReviewAccessService } from './review-access.service';

/** #2395 — review access, granted and ended by a TenantAdmin only. */
@Controller('users/:id/review-access')
@UseGuards(JwtAuthGuard, GlobalRoleGuard)
@RequireGlobalRole('TenantAdmin')
export class ReviewAccessController {
  constructor(private readonly reviewAccess: ReviewAccessService) {}

  @Get()
  get(@Param('id') userId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ReviewAccessResponseDto> {
    return this.reviewAccess.get(userId, this.context(tenant, req));
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  grant(
    @Param('id') userId: string,
    @Body() dto: GrantReviewAccessDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ReviewAccessResponseDto> {
    return this.reviewAccess.grant(userId, dto, this.context(tenant, req));
  }

  @Delete(':schoolId')
  end(
    @Param('id') userId: string,
    @Param('schoolId') schoolId: string,
    @Body() dto: EndReviewAccessDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ReviewAccessResponseDto> {
    return this.reviewAccess.end(userId, schoolId, dto, this.context(tenant, req));
  }

  private context(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}
