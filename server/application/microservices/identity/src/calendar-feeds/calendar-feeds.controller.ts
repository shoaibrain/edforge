import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createZodDto } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, PublicRoute } from '@app/auth';
import {
  createCalendarFeedSchema,
  revokeCalendarFeedQuerySchema,
  type CalendarFeedCreatedDto,
  type CalendarFeedListResponseDto,
} from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities/base.entity';
import { CalendarFeedsService } from './calendar-feeds.service';

export class CreateCalendarFeedDtoZ extends createZodDto(createCalendarFeedSchema) {}
export class RevokeCalendarFeedQueryDtoZ extends createZodDto(revokeCalendarFeedQuerySchema) {}

const NOT_FOUND_BODY = { statusCode: 404, errorCode: 'NOT_FOUND', message: 'Not found' };

/**
 * R4B-9 — the caller's calendar subscription feeds (JWT), and the feed itself
 * (no JWT: the secret in the path is the credential, like `GET /tenants/lookup`
 * carries none). The guard is per method so the feed route stays outside it.
 */
@Controller('calendar-feeds')
export class CalendarFeedsController {
  constructor(private readonly feeds: CalendarFeedsService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  async list(@TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<CalendarFeedListResponseDto> {
    return { items: await this.feeds.list(this.context(tenant, req)) };
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  async createOrRotate(
    @Body() body: CreateCalendarFeedDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CalendarFeedCreatedDto> {
    return this.feeds.createOrRotate(body.schoolId, this.context(tenant, req));
  }

  @Delete()
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(
    @Query() query: RevokeCalendarFeedQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.feeds.revoke(query.schoolId, this.context(tenant, req));
  }

  /**
   * GET /calendar-feeds/{token}.ics — text/calendar. Every refusal is a bare
   * 404, answered here rather than thrown, so the exception filter never logs
   * the path (which holds the secret). A read failure is a 503 the same way.
   */
  @PublicRoute()
  @Get(':token')
  async feed(@Param('token') segment: string, @Res() res: Response): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    let body: string | null;
    try {
      body = await this.feeds.render(segment);
    } catch {
      res.status(HttpStatus.SERVICE_UNAVAILABLE).setHeader('Cache-Control', 'no-store');
      res.json({ statusCode: 503, errorCode: 'SERVICE_UNAVAILABLE', message: 'The calendar could not be read. Retry later.' });
      return;
    }
    if (body === null) {
      res.status(HttpStatus.NOT_FOUND).setHeader('Cache-Control', 'no-store');
      res.json(NOT_FOUND_BODY);
      return;
    }
    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Cache-Control', 'private, max-age=900');
    res.send(body);
  }

  private context(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole as RequestContext['globalRole'],
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}
