/**
 * School Users Controller - List users at a school via GSI3
 */

import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
  Req,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { UsersService } from '../users/users.service';
import { RolesService } from '../roles/roles.service';
import { RequestContext } from '../common/entities';
import type { SchoolUserLookupResponseDto, UserResponseDto } from '@aibrains/shared-types';

const lookupEmailSchema = z.string().trim().toLowerCase().email();

@Controller('schools')
@UseGuards(JwtAuthGuard)
export class SchoolUsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly rolesService: RolesService,
  ) {}

  /**
   * Get users at a school
   * GET /schools/:schoolId/users?role=Teacher&limit=50&cursor=...
   *
   * Authorization: TenantAdmin OR Principal/VicePrincipal at the school.
   */
  @Get(':schoolId/users')
  async getSchoolUsers(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('role') role?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<{
    schoolId: string;
    users: UserResponseDto[];
    lastEvaluatedKey?: string;
    hasMore: boolean;
  }> {
    const context = this.buildContext(tenant, req);

    // Authorization: TenantAdmin bypasses
    if (context.globalRole !== 'TenantAdmin') {
      // Check if caller has Principal or VicePrincipal role at this school
      try {
        const callerRole = await this.rolesService.getRole(context.userId, schoolId, context);
        if (callerRole.role !== 'Principal' && callerRole.role !== 'VicePrincipal') {
          throw new ForbiddenException('Requires TenantAdmin, Principal, or VicePrincipal at this school');
        }
      } catch (error) {
        if (error instanceof ForbiddenException) throw error;
        throw new ForbiddenException('Requires TenantAdmin, Principal, or VicePrincipal at this school');
      }
    }

    const parsedLimit = limit ? parseInt(limit, 10) : 50;

    const result = await this.usersService.searchUsers(
      context,
      { schoolId, role },
      parsedLimit,
      cursor
    );

    return {
      schoolId,
      users: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * CORE-5.B10 — a user of this tenant by email, so a guardian's portal link
   * can be repaired (5.B11): `{ userId, accountStatus }` or 404.
   * GET /schools/:schoolId/users/lookup?email=
   *
   * Authorization: TenantAdmin, or an active, unexpired Principal or
   * VicePrincipal role at the school.
   */
  @Get(':schoolId/users/lookup')
  async lookupSchoolUser(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('email') email?: string,
  ): Promise<SchoolUserLookupResponseDto> {
    const context = this.buildContext(tenant, req);
    await this.requireSchoolAdmin(context, schoolId);
    const parsed = lookupEmailSchema.safeParse(email ?? '');
    if (!parsed.success) throw new BadRequestException({ code: 'INVALID_EMAIL', message: 'email must be an email address' });
    const found = await this.usersService.lookupByEmail(parsed.data, context);
    if (!found) throw new NotFoundException({ code: 'USER_NOT_FOUND', message: 'No user with this email in the tenant' });
    return found;
  }

  private async requireSchoolAdmin(context: RequestContext, schoolId: string): Promise<void> {
    if (context.globalRole === 'TenantAdmin') return;
    const role = await this.rolesService.getRole(context.userId, schoolId, context).catch(() => null);
    const live = !!role && role.isActive && (!role.expiresAt || new Date(role.expiresAt) > new Date());
    const held = role && Array.isArray(role.roles) && role.roles.includes(role.role) ? role.roles : role ? [role.role] : [];
    if (!live || !held.some((r) => r === 'Principal' || r === 'VicePrincipal')) {
      throw new ForbiddenException({ code: 'SCHOOL_USER_LOOKUP_FORBIDDEN', message: 'Requires TenantAdmin, or Principal or VicePrincipal at this school' });
    }
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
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
