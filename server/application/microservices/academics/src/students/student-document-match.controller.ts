import { Body, Controller, HttpCode, Logger, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { matchStudentDocumentsSchema, type StudentDocumentMatchListDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { MatchStudentDocumentsDtoZ, StudentDocumentQueryDtoZ } from '../common/dto/zod-dtos';
import { StudentDocumentMatchService } from './student-document-match.service';
import { contextOf } from './student-documents.controller';

/** #1846 D5 — the bulk scan inbox's matcher; it files nothing. */
@Controller('academics/student-documents')
@UseGuards(JwtAuthGuard)
export class StudentDocumentMatchController {
  private readonly logger = new Logger(StudentDocumentMatchController.name);

  constructor(private readonly matcher: StudentDocumentMatchService) {}

  /** POST /academics/student-documents/match?schoolId= */
  @Post('match')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(matchStudentDocumentsSchema, 'students.documents.match')
  async match(
    @Query() q: StudentDocumentQueryDtoZ,
    @Body() dto: MatchStudentDocumentsDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentDocumentMatchListDto> {
    this.logger.log(`POST /academics/student-documents/match — schoolId=${q.schoolId} files=${dto.files.length}`);
    return this.matcher.match(q.schoolId, dto, contextOf(tenant, req));
  }
}
