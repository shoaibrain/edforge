import { Body, Controller, Get, HttpCode, Logger, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  recordMessageConsentSchema,
  sendAbsenceTextSchema,
  updateAbsenceTemplateSchema,
  type AbsenceTemplateDto,
  type AbsenceTextSendDto,
  type MessageConsentDto,
  type MessageConsentListDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AbsenceQueueAccess } from '../common/decorators/absence-queue-access.decorator';
import { StrictBody } from '../common/dto/strict-body';
import {
  MessageConsentQueryDtoZ,
  MessagingSchoolQueryDtoZ,
  RecordMessageConsentDtoZ,
  SendAbsenceTextDtoZ,
  UpdateAbsenceTemplateDtoZ,
} from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { AbsenceTextsFlagGuard } from './absence-texts-flag.guard';
import { AbsenceTextsService } from './absence-texts.service';

/** ACAD-9.B02 (#1251.2) — texts to the guardians of absent students, the school's template and guardians' consent. */
@Controller('messages')
@UseGuards(JwtAuthGuard, AbsenceTextsFlagGuard)
export class GuardianMessagesController {
  private readonly logger = new Logger(GuardianMessagesController.name);

  constructor(private readonly absenceTexts: AbsenceTextsService) {}

  /** POST /messages/guardians/absence */
  @Post('guardians/absence')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @AbsenceQueueAccess(['Staff'])
  @StrictBody(sendAbsenceTextSchema, 'messages.guardians.absence.send')
  async sendAbsence(@Body() dto: SendAbsenceTextDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AbsenceTextSendDto> {
    this.logger.log(`POST /messages/guardians/absence — schoolId=${dto.schoolId} date=${dto.date} students=${dto.studentIds.length} dryRun=${dto.dryRun === true}`);
    return this.absenceTexts.send(dto, contextOf(tenant, req));
  }

  /** GET /messages/guardians/absence/template?schoolId= */
  @Get('guardians/absence/template')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @AbsenceQueueAccess(['Staff'])
  async getTemplate(@Query() q: MessagingSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AbsenceTemplateDto> {
    return this.absenceTexts.template(q.schoolId, contextOf(tenant, req));
  }

  /** PUT /messages/guardians/absence/template?schoolId= — saving is approving. */
  @Put('guardians/absence/template')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(updateAbsenceTemplateSchema, 'messages.guardians.absence.template')
  async saveTemplate(@Query() q: MessagingSchoolQueryDtoZ, @Body() dto: UpdateAbsenceTemplateDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AbsenceTemplateDto> {
    this.logger.log(`PUT /messages/guardians/absence/template — schoolId=${q.schoolId} language=${dto.language}`);
    return this.absenceTexts.saveTemplate(q.schoolId, dto, contextOf(tenant, req));
  }

  /** GET /messages/guardians/absence/:sendId?schoolId= */
  @Get('guardians/absence/:sendId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @AbsenceQueueAccess(['Staff', 'Teacher'])
  async getAbsenceSend(@Param('sendId') sendId: string, @Query() q: MessagingSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AbsenceTextSendDto> {
    return this.absenceTexts.get(q.schoolId, sendId, contextOf(tenant, req));
  }

  /** GET /messages/consents?schoolId=&studentId= */
  @Get('consents')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async consents(@Query() q: MessageConsentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MessageConsentListDto> {
    return this.absenceTexts.consents(q.schoolId, q.studentId, contextOf(tenant, req));
  }

  /** PUT /messages/consents */
  @Put('consents')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(recordMessageConsentSchema, 'messages.consents.record')
  async recordConsent(@Body() dto: RecordMessageConsentDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MessageConsentDto> {
    return this.absenceTexts.recordConsent(dto, contextOf(tenant, req));
  }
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
