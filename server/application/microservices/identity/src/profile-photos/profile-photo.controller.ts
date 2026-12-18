import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createZodDto } from 'nestjs-zod';
import {
  profilePhotoCompleteRequestSchema,
  profilePhotoQuerySchema,
  profilePhotoUploadRequestSchema,
  type ProfilePhotoResponseDto,
  type ProfilePhotoUploadResponseDto,
} from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequestContext } from '../common/entities/base.entity';
import { sendCachedImage } from '../common/utils/cached-image-response';
import { ProfilePhotoService } from './profile-photo.service';
import type { PhotoSubject } from './photo-url';
import { StaffPhotoReadGuard } from './staff-photo-read.guard';

export class ProfilePhotoUploadDtoZ extends createZodDto(profilePhotoUploadRequestSchema) {}
export class ProfilePhotoCompleteDtoZ extends createZodDto(profilePhotoCompleteRequestSchema) {}
export class ProfilePhotoQueryDtoZ extends createZodDto(profilePhotoQuerySchema) {}

function contextOf(tenant: TenantContext, req: Request): RequestContext {
  return {
    userId: tenant.userId,
    tenantId: tenant.tenantId,
    email: tenant.email,
    globalRole: tenant.globalRole,
    jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    username: tenant.username,
  };
}

/**
 * R4B-6 (BA5) — a user's photo. Changing it: self or TenantAdmin, as for
 * `PATCH /users/:id`. Reading it: self or TenantAdmin, as for `GET /users/:id`
 * (both checked in ProfilePhotoService).
 */
@Controller('users/:userId/photo')
@UseGuards(JwtAuthGuard)
export class UserPhotoController {
  constructor(private readonly photos: ProfilePhotoService) {}

  @Post()
  async presign(@Param('userId') userId: string, @Body() dto: ProfilePhotoUploadDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ProfilePhotoUploadResponseDto> {
    return this.photos.presign(user(userId), dto, contextOf(tenant, req));
  }

  @Patch()
  async complete(@Param('userId') userId: string, @Body() dto: ProfilePhotoCompleteDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ProfilePhotoResponseDto> {
    return this.photos.complete(user(userId), dto, contextOf(tenant, req));
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('userId') userId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<void> {
    await this.photos.remove(user(userId), contextOf(tenant, req));
  }

  @Get()
  async read(@Param('userId') userId: string, @Query() q: ProfilePhotoQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request, @Res() res: Response): Promise<void> {
    const image = await this.photos.read(user(userId), contextOf(tenant, req), q.size);
    sendCachedImage(req, res, image, q.v);
  }
}

/**
 * R4B-6 (BA5) — a staff member's photo. Changing it: TenantAdmin (as for
 * `PATCH /staff/:staffId`) or the staff member through their linked login,
 * checked in ProfilePhotoService. Reading it: StaffPhotoReadGuard.
 */
@Controller('staff/:staffId/photo')
@UseGuards(JwtAuthGuard)
export class StaffPhotoController {
  constructor(private readonly photos: ProfilePhotoService) {}

  @Post()
  async presign(@Param('staffId') staffId: string, @Body() dto: ProfilePhotoUploadDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ProfilePhotoUploadResponseDto> {
    return this.photos.presign(staff(staffId), dto, contextOf(tenant, req));
  }

  @Patch()
  async complete(@Param('staffId') staffId: string, @Body() dto: ProfilePhotoCompleteDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ProfilePhotoResponseDto> {
    return this.photos.complete(staff(staffId), dto, contextOf(tenant, req));
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('staffId') staffId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<void> {
    await this.photos.remove(staff(staffId), contextOf(tenant, req));
  }

  @Get()
  @UseGuards(StaffPhotoReadGuard)
  async read(@Param('staffId') staffId: string, @Query() q: ProfilePhotoQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request, @Res() res: Response): Promise<void> {
    const image = await this.photos.read(staff(staffId), contextOf(tenant, req), q.size);
    sendCachedImage(req, res, image, q.v);
  }
}

function user(id: string): PhotoSubject {
  return { kind: 'users', id };
}

function staff(id: string): PhotoSubject {
  return { kind: 'staff', id };
}
