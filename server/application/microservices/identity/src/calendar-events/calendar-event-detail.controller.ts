import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { ZodValidationException } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { CalendarEventDetailService } from './calendar-event-detail.service';
import { putCalendarEventDetailSchema, type CalendarDayEventsDto, type CalendarEventItemDto } from './calendar-event-detail';

/** #2425 — the day's events for Today, behind `acadCalendarEventDetail`. */
@Controller('schools/:schoolId/calendar-dates/:date/events')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CalendarEventDetailController {
  constructor(private readonly service: CalendarEventDetailService) {}

  @Get()
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Param('date') date: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CalendarDayEventsDto> {
    return this.service.listDay(schoolId, date, contextOf(tenant, req));
  }

  @Put(':eventKey/detail')
  @RequirePermission({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' })
  async putDetail(
    @Param('schoolId') schoolId: string,
    @Param('date') date: string,
    @Param('eventKey') eventKey: string,
    @Body() body: unknown,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CalendarEventItemDto> {
    const parsed = putCalendarEventDetailSchema.safeParse(body ?? {});
    if (!parsed.success) throw new ZodValidationException(parsed.error);
    return this.service.putDetail(schoolId, date, eventKey, parsed.data, contextOf(tenant, req));
  }

  @Post(':eventKey/seen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async seen(
    @Param('schoolId') schoolId: string,
    @Param('date') date: string,
    @Param('eventKey') eventKey: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ eventKey: string; changeStamp: string; seenAt: string }> {
    return this.service.markSeen(schoolId, date, eventKey, contextOf(tenant, req));
  }
}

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
