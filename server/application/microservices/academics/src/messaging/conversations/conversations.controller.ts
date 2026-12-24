import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import {
  assignConversationSchema, closeConversationSchema, type ConversationSummaryDto,
  createConversationAttachmentSchema, markConversationReadSchema, sendConversationMessageSchema, startConversationSchema,
  leaveConversationSchema, muteConversationSchema, type LeaveConversationResultDto,
  type ConversationAttachmentDownloadDto, type ConversationAttachmentThumbnailDto, type ConversationAttachmentUploadDto, type ConversationListDto, type ConversationRecipientsDto, type ConversationMessageDto, type ConversationMessagesDto, type StartConversationResultDto,
} from '@aibrains/shared-types';
import { StrictBody } from '../../common/dto/strict-body';
import {
  AssignConversationDtoZ, CloseConversationDtoZ,
  LeaveConversationDtoZ, MuteConversationDtoZ,
  ConversationAttachmentQueryDtoZ, ConversationListQueryDtoZ, ConversationMessagesQueryDtoZ, ConversationRecipientsQueryDtoZ, CreateConversationAttachmentDtoZ, MarkConversationReadDtoZ, SendConversationMessageDtoZ, StartConversationDtoZ,
} from '../../common/dto/zod-dtos';
import type { RequestContext } from '../../common/entities';
import { ConversationsFlagGuard } from './conversations-flag.guard';
import { ConversationsService } from './conversations.service';

/**
 * #1798 — conversations. No permission resource: the caller's party comes from
 * their verified token and role at the school, a person reads only
 * conversations they are a member of (404 otherwise), and who they may start
 * one with is decided by the service from live school records.
 */
@Controller('messages/conversations')
@UseGuards(JwtAuthGuard, ConversationsFlagGuard)
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  /** GET /messages/conversations?schoolId=&cursor= */
  @Get()
  list(@Query() q: ConversationListQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationListDto> {
    return this.conversations.list(q, contextOf(tenant, req));
  }

  /** GET /messages/conversations/recipients?schoolId=&q=&cursor=&limit= — who the caller may start a conversation with */
  @Get('recipients')
  recipients(@Query() q: ConversationRecipientsQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationRecipientsDto> {
    return this.conversations.recipients(q, contextOf(tenant, req));
  }

  /** GET /messages/conversations/supervised?schoolId=&cursor= — school leaders only */
  @Get('supervised')
  supervised(@Query() q: ConversationListQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationListDto> {
    return this.conversations.supervisedList(q, contextOf(tenant, req));
  }

  /** GET /messages/conversations/supervised/:conversationId/messages?schoolId=&before=&limit= — school leaders only, audited */
  @Get('supervised/:conversationId/messages')
  supervisedMessages(@Param('conversationId', ParseUUIDPipe) id: string, @Query() q: ConversationMessagesQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationMessagesDto> {
    return this.conversations.supervisedMessages(id, q, contextOf(tenant, req));
  }

  /** POST /messages/conversations */
  @Post()
  @HttpCode(200)
  @StrictBody(startConversationSchema, 'messages.conversations.start')
  start(@Body() dto: StartConversationDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StartConversationResultDto> {
    return this.conversations.start(dto, contextOf(tenant, req));
  }

  /** POST /messages/conversations/draft-attachments — #2372: announce a file for the first message of a conversation, get its presigned upload */
  @Post('draft-attachments')
  @HttpCode(200)
  @StrictBody(createConversationAttachmentSchema, 'messages.conversations.draftAttachments.create')
  createDraftAttachment(@Body() dto: CreateConversationAttachmentDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationAttachmentUploadDto> {
    return this.conversations.createDraftAttachment(dto, contextOf(tenant, req));
  }

  /** GET /messages/conversations/draft-attachments/:attachmentId?schoolId= — the uploader's own unsent file: scan state, and a link once clean */
  @Get('draft-attachments/:attachmentId')
  draftAttachment(@Param('attachmentId', ParseUUIDPipe) attachmentId: string, @Query() q: ConversationAttachmentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationAttachmentDownloadDto> {
    return this.conversations.draftAttachmentDownload(attachmentId, q, contextOf(tenant, req));
  }

  /** GET /messages/conversations/:conversationId/messages?schoolId=&before=&limit= */
  @Get(':conversationId/messages')
  messages(@Param('conversationId', ParseUUIDPipe) id: string, @Query() q: ConversationMessagesQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationMessagesDto> {
    return this.conversations.messages(id, q, contextOf(tenant, req));
  }

  /** POST /messages/conversations/:conversationId/messages */
  @Post(':conversationId/messages')
  @HttpCode(200)
  @StrictBody(sendConversationMessageSchema, 'messages.conversations.send')
  send(@Param('conversationId', ParseUUIDPipe) id: string, @Body() dto: SendConversationMessageDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationMessageDto> {
    return this.conversations.send(id, dto, contextOf(tenant, req));
  }

  /** POST /messages/conversations/:conversationId/attachments — announce a file, get its presigned upload */
  @Post(':conversationId/attachments')
  @HttpCode(200)
  @StrictBody(createConversationAttachmentSchema, 'messages.conversations.attachments.create')
  createAttachment(@Param('conversationId', ParseUUIDPipe) id: string, @Body() dto: CreateConversationAttachmentDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationAttachmentUploadDto> {
    return this.conversations.createAttachment(id, dto, contextOf(tenant, req));
  }

  /** GET /messages/conversations/:conversationId/attachments/:attachmentId?schoolId= — a short-lived download link */
  @Get(':conversationId/attachments/:attachmentId')
  attachment(@Param('conversationId', ParseUUIDPipe) id: string, @Param('attachmentId', ParseUUIDPipe) attachmentId: string, @Query() q: ConversationAttachmentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationAttachmentDownloadDto> {
    return this.conversations.attachmentDownload(id, attachmentId, q, contextOf(tenant, req));
  }

  /** POST /messages/conversations/:conversationId/mute — the caller's own mute, on or off (#2424, acadConversationMute) */
  @Post(':conversationId/mute')
  @HttpCode(200)
  @StrictBody(muteConversationSchema, 'messages.conversations.mute')
  mute(@Param('conversationId', ParseUUIDPipe) id: string, @Body() dto: MuteConversationDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationSummaryDto> {
    return this.conversations.mute(id, dto, contextOf(tenant, req));
  }

  /** POST /messages/conversations/:conversationId/leave — the caller leaves a staff group (#2424, acadConversationMute) */
  @Post(':conversationId/leave')
  @HttpCode(200)
  @StrictBody(leaveConversationSchema, 'messages.conversations.leave')
  leave(@Param('conversationId', ParseUUIDPipe) id: string, @Body() dto: LeaveConversationDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<LeaveConversationResultDto> {
    return this.conversations.leave(id, dto, contextOf(tenant, req));
  }

  /** GET /messages/conversations/:conversationId/attachments/:attachmentId/thumbnail?schoolId= — #2372: a short-lived link to an image's 96px copy */
  @Get(':conversationId/attachments/:attachmentId/thumbnail')
  thumbnail(@Param('conversationId', ParseUUIDPipe) id: string, @Param('attachmentId', ParseUUIDPipe) attachmentId: string, @Query() q: ConversationAttachmentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationAttachmentThumbnailDto> {
    return this.conversations.attachmentThumbnail(id, attachmentId, q, contextOf(tenant, req));
  }

  /** POST /messages/conversations/:conversationId/read */
  @Post(':conversationId/read')
  @HttpCode(200)
  @StrictBody(markConversationReadSchema, 'messages.conversations.read')
  read(@Param('conversationId', ParseUUIDPipe) id: string, @Body() dto: MarkConversationReadDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ read: true }> {
    return this.conversations.markRead(id, dto, contextOf(tenant, req));
  }

  /** POST /messages/conversations/:conversationId/assign — office staff, an office conversation (#2371, acadOfficeAssign) */
  @Post(':conversationId/assign')
  @HttpCode(200)
  @StrictBody(assignConversationSchema, 'messages.conversations.assign')
  assign(@Param('conversationId', ParseUUIDPipe) id: string, @Body() dto: AssignConversationDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationSummaryDto> {
    return this.conversations.assign(id, dto, contextOf(tenant, req));
  }

  /** POST /messages/conversations/:conversationId/close — office staff, an office conversation (#2371, acadOfficeAssign) */
  @Post(':conversationId/close')
  @HttpCode(200)
  @StrictBody(closeConversationSchema, 'messages.conversations.close')
  close(@Param('conversationId', ParseUUIDPipe) id: string, @Body() dto: CloseConversationDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ConversationSummaryDto> {
    return this.conversations.close(id, dto, contextOf(tenant, req));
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
