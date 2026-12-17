import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createZodDto } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { addStudentDocumentSchema, studentPhotoQuerySchema, type AddStudentDocumentResponseDto, type StudentDocumentResponseDto } from '@aibrains/shared-types';
import { StrictBody } from '../common/dto/strict-body';
import { AddStudentDocumentDtoZ, StudentDocumentQueryDtoZ } from '../common/dto/zod-dtos';
import { StudentSelfPhotoService } from './student-self-photo.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { StudentDocumentPhotoService, type StudentPhotoAnswer } from './student-document-photo.service';

export class StudentPhotoQueryDtoZ extends createZodDto(studentPhotoQuerySchema) {}

/** #1777 — a student's photo: GET /academics/students/:studentId/photo?schoolId=&size=96&v= */
@Controller('academics/students/:studentId/photo')
@UseGuards(JwtAuthGuard)
export class StudentDocumentPhotoController {
  constructor(private readonly photos: StudentDocumentPhotoService, private readonly selfPhotos: StudentSelfPhotoService) {}

  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async read(
    @Param('studentId') studentId: string,
    @Query() q: StudentPhotoQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    sendPhoto(req, res, await this.photos.read(q.schoolId, studentId, q.size, contextOf(tenant, req)), q.v);
  }

  /** POST /academics/students/:studentId/photo?schoolId= — the student's own photo (setting + age checked in the service). */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(addStudentDocumentSchema, 'students.photo.selfAdd')
  async selfAdd(
    @Param('studentId') studentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @Body() dto: AddStudentDocumentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AddStudentDocumentResponseDto> {
    return this.selfPhotos.add(q.schoolId, studentId, dto, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/photo/:documentId/complete?schoolId= */
  @Post(':documentId/complete')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async selfComplete(
    @Param('studentId') studentId: string,
    @Param('documentId') documentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentDocumentResponseDto> {
    return this.selfPhotos.complete(q.schoolId, studentId, documentId, contextOf(tenant, req));
  }
}

/**
 * The copy is private to the caller's browser: cacheable for good only at
 * the current `?v=`, else revalidated by ETag. A redirect to a signed read is
 * never cached (the URL dies in two minutes).
 */
export function sendPhoto(req: Pick<Request, 'headers'>, res: Response, answer: StudentPhotoAnswer, requestedVersion?: string): void {
  if (answer.kind === 'redirect') {
    res.set({ 'Cache-Control': 'no-store' });
    res.redirect(302, answer.url);
    return;
  }
  // Closed on both kinds: anything else (the cross-tenant probe's stand-in answer) has nothing to send and must not throw.
  if (answer.kind !== 'bytes') return;
  const etag = `"${answer.version}-w96"`;
  res.set({
    'Cache-Control': requestedVersion === answer.version ? 'private, max-age=31536000, immutable' : 'private, no-cache',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  });
  const inm = req.headers['if-none-match'];
  if (typeof inm === 'string' && inm.split(',').map((t) => t.trim().replace(/^W\//, '')).includes(etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).type(answer.contentType).send(answer.bytes);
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
