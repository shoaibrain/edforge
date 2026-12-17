import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Post, Put, Query, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import { pushSubscribeSchema, pushUnsubscribeSchema, updateMessagePrefsSchema, type MessagePrefsDto, type PushKeyDto } from '@aibrains/shared-types';
import { StrictBody } from '../../common/dto/strict-body';
import { MessagePrefsQueryDtoZ, PushSubscribeDtoZ, PushUnsubscribeDtoZ, UpdateMessagePrefsDtoZ } from '../../common/dto/zod-dtos';
import type { RequestContext } from '../../common/entities';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { SystemInboxService } from '../system/system-inbox.service';
import { MessagePrefsFlagGuard } from './message-prefs-flag.guard';
import { MessagePrefsService, PushEndpointError } from './message-prefs.service';

/**
 * #1798 — the caller's own message preferences and push subscriptions. They
 * belong to the person in the role the request acts in at the school, found
 * from the verified token exactly as the inbox does (never from a request
 * field), so nobody reads or changes another person's settings.
 */
@Controller('messages')
@UseGuards(JwtAuthGuard, MessagePrefsFlagGuard)
export class MessagePrefsController {
  constructor(private readonly prefs: MessagePrefsService, private readonly parties: SystemInboxService, private readonly identity: IdentityClientService) {}

  private async party(schoolId: string, tenant: TenantContext, req: Request): Promise<string> {
    const party = await this.parties.party(schoolId, contextOf(tenant, req));
    if (!party) throw new NotFoundException({ code: 'NO_MESSAGE_PARTY', message: 'You have no messaging profile at this school' });
    return party;
  }

  /** GET /messages/preferences?schoolId= */
  @Get('preferences')
  async get(@Query() q: MessagePrefsQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MessagePrefsDto> {
    return this.prefs.get(tenant.tenantId, await this.party(q.schoolId, tenant, req));
  }

  /** PUT /messages/preferences */
  @Put('preferences')
  @StrictBody(updateMessagePrefsSchema, 'messages.preferences.put')
  async put(@Body() dto: UpdateMessagePrefsDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MessagePrefsDto> {
    const { schoolId, ...prefs } = dto;
    const party = await this.party(schoolId, tenant, req);
    // Quiet hours are read by the worker with no request, so they are saved with the school's time zone.
    let timeZone: string | undefined;
    if (prefs.quietHours) {
      timeZone = (await this.identity.getTenantTimezone(contextOf(tenant, req))) ?? undefined;
      if (!timeZone) throw new ServiceUnavailableException({ code: 'TIMEZONE_UNAVAILABLE', message: 'The school time zone could not be read right now. Try again.' });
    }
    return this.prefs.put(tenant.tenantId, party, prefs, timeZone);
  }

  /** GET /messages/push/key — the public key a browser subscribes with. */
  @Get('push/key')
  key(): Promise<PushKeyDto> {
    return this.prefs.publicKey();
  }

  /** POST /messages/push/subscriptions */
  @Post('push/subscriptions')
  @HttpCode(200)
  @StrictBody(pushSubscribeSchema, 'messages.push.subscribe')
  async subscribe(@Body() dto: PushSubscribeDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ subscribed: true }> {
    const party = await this.party(dto.schoolId, tenant, req);
    try {
      return await this.prefs.subscribe(tenant.tenantId, party, dto);
    } catch (err) {
      if (err instanceof PushEndpointError) throw new BadRequestException({ code: err.code, message: err.message });
      throw err;
    }
  }

  /** POST /messages/push/unsubscribe */
  @Post('push/unsubscribe')
  @HttpCode(200)
  @StrictBody(pushUnsubscribeSchema, 'messages.push.unsubscribe')
  async unsubscribe(@Body() dto: PushUnsubscribeDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ unsubscribed: true }> {
    return this.prefs.unsubscribe(tenant.tenantId, await this.party(dto.schoolId, tenant, req), dto.endpoint);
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
