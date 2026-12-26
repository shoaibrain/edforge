import { Body, Controller, HttpCode, Logger, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import { classMoveSchema, gradeCorrectionSchema, type ClassMoveResult, type GradeCorrectionResult } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { ClassFixService } from './class-fix.service';

export class ClassMoveDtoZ extends createZodDto(classMoveSchema) {}
export class GradeCorrectionDtoZ extends createZodDto(gradeCorrectionSchema) {}

@Controller('academics')
@UseGuards(JwtAuthGuard)
export class ClassFixController {
  private readonly logger = new Logger(ClassFixController.name);

  constructor(private readonly classFix: ClassFixService) {}

  @Post('schools/:schoolId/students/:studentId/class-move')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'edit' })
  async moveClass(
    @Param('schoolId') schoolId: string,
    @Param('studentId') studentId: string,
    @Body() dto: ClassMoveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ClassMoveResult> {
    this.logger.log(`POST /academics/schools/${schoolId}/students/{studentId}/class-move`);
    return this.classFix.moveClass(schoolId, studentId, dto, this.buildContext(tenant, req));
  }

  @Post('schools/:schoolId/students/:studentId/grade-correction')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'edit' })
  async correctGrade(
    @Param('schoolId') schoolId: string,
    @Param('studentId') studentId: string,
    @Body() dto: GradeCorrectionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradeCorrectionResult> {
    this.logger.log(`POST /academics/schools/${schoolId}/students/{studentId}/grade-correction`);
    return this.classFix.correctGrade(schoolId, studentId, dto, this.buildContext(tenant, req));
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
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
}
