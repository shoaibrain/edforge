import { Body, Controller, Logger, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { linkSharedContactSchema, updateSharedContactSchema, type SharedContactResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { LinkSharedContactDtoZ, UpdateSharedContactDtoZ } from '../common/dto/zod-dtos';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { SharedContactsService } from './shared-contacts';

/** ACAD-6.B02 (#1261.2) — one guardian shared by siblings: link the rows, then edit the person once. */
@Controller('academics/schools/:schoolId/contacts')
@UseGuards(JwtAuthGuard)
export class SharedContactsController {
  private readonly logger = new Logger(SharedContactsController.name);

  constructor(private readonly contacts: SharedContactsService) {}

  /** POST /academics/schools/:schoolId/contacts */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(linkSharedContactSchema, 'contacts.link')
  async link(
    @Param('schoolId') schoolId: string,
    @Body() dto: LinkSharedContactDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SharedContactResponseDto> {
    this.logger.log(`POST /academics/schools/${schoolId}/contacts — members=${dto.members.length}`);
    return this.contacts.link(schoolId, dto, contextOf(tenant, req, schoolId));
  }

  /** PATCH /academics/schools/:schoolId/contacts/:contactUniqueId */
  @Patch(':contactUniqueId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(updateSharedContactSchema, 'contacts.update')
  async update(
    @Param('schoolId') schoolId: string,
    @Param('contactUniqueId') contactUniqueId: string,
    @Body() dto: UpdateSharedContactDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SharedContactResponseDto> {
    this.logger.log(`PATCH /academics/schools/${schoolId}/contacts/${contactUniqueId} — fields=${Object.keys(dto).sort().join(',')}`);
    return this.contacts.update(schoolId, contactUniqueId, dto, contextOf(tenant, req, schoolId));
  }
}

function contextOf(tenant: TenantContext, req: Request, schoolId: string): RequestContext {
  return {
    userId: tenant.userId,
    tenantId: tenant.tenantId,
    email: tenant.email,
    emailVerified: tenant.emailVerified,
    role: tenant.globalRole,
    jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    username: tenant.username,
    schoolId,
  };
}
