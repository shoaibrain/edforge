import { BadRequestException, Body, Controller, Get, HttpCode, Post, Put, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import { messagePrefsSchema, pushSubscribeSchema, pushUnsubscribeSchema, type MessagePrefsDto, type PushKeyDto } from '@aibrains/shared-types';
import { StrictBody } from '../../common/dto/strict-body';
import { MessagePrefsDtoZ, PushSubscribeDtoZ, PushUnsubscribeDtoZ } from '../../common/dto/zod-dtos';
import { MessagePrefsFlagGuard } from './message-prefs-flag.guard';
import { MessagePrefsService, PushEndpointError } from './message-prefs.service';

/**
 * #1798 — the caller's own message preferences and push subscriptions. The
 * user is the verified token's, never a request field, so nobody reads or
 * changes another person's settings.
 */
@Controller('messages')
@UseGuards(JwtAuthGuard, MessagePrefsFlagGuard)
export class MessagePrefsController {
  constructor(private readonly prefs: MessagePrefsService) {}

  /** GET /messages/preferences */
  @Get('preferences')
  get(@TenantCredentials() tenant: TenantContext): Promise<MessagePrefsDto> {
    return this.prefs.get(tenant.tenantId, tenant.userId);
  }

  /** PUT /messages/preferences */
  @Put('preferences')
  @StrictBody(messagePrefsSchema, 'messages.preferences.put')
  put(@Body() dto: MessagePrefsDtoZ, @TenantCredentials() tenant: TenantContext): Promise<MessagePrefsDto> {
    return this.prefs.put(tenant.tenantId, tenant.userId, dto);
  }

  /** GET /messages/push/key — the public key a browser subscribes with. */
  @Get('push/key')
  key(): PushKeyDto {
    return this.prefs.publicKey();
  }

  /** POST /messages/push/subscriptions */
  @Post('push/subscriptions')
  @HttpCode(200)
  @StrictBody(pushSubscribeSchema, 'messages.push.subscribe')
  async subscribe(@Body() dto: PushSubscribeDtoZ, @TenantCredentials() tenant: TenantContext): Promise<{ subscribed: true }> {
    try {
      return await this.prefs.subscribe(tenant.tenantId, tenant.userId, dto);
    } catch (err) {
      if (err instanceof PushEndpointError) throw new BadRequestException({ code: err.code, message: err.message });
      throw err;
    }
  }

  /** POST /messages/push/unsubscribe */
  @Post('push/unsubscribe')
  @HttpCode(200)
  @StrictBody(pushUnsubscribeSchema, 'messages.push.unsubscribe')
  unsubscribe(@Body() dto: PushUnsubscribeDtoZ, @TenantCredentials() tenant: TenantContext): Promise<{ unsubscribed: true }> {
    return this.prefs.unsubscribe(tenant.tenantId, tenant.userId, dto.endpoint);
  }
}
