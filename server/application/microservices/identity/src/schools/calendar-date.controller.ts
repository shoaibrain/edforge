/**
 * Calendar Date Controller - CalendarDate REST endpoints + calendar generation
 *
 * Routes:
 * - /schools/:schoolId/calendar-dates
 * - /schools/:schoolId/academic-years/:yearId/generate-calendar
 */

import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import { CalendarDateService } from './calendar-date.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import {
  CreateCalendarDateDtoZ,
  UpdateCalendarDateDtoZ,
  GenerateCalendarDtoZ,
  BulkUpdateCalendarDatesDtoZ,
} from '../common/dto/zod-dtos';
import type {
  CalendarDateResponseDto,
  CalendarDateListResponseDto,
  CalendarSummaryDto,
} from '@aibrains/shared-types';
import { RequestContext } from '../common/entities';
import { getHolidaysForLocale, hasHolidayData, getSupportedHolidayLocales } from '../data/holidays';

@Controller('schools/:schoolId')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CalendarDateController {
  constructor(private readonly calendarDateService: CalendarDateService) {}

  // ============================================
  // CalendarDate CRUD
  // ============================================

  /**
   * List calendar dates with filtering
   * GET /schools/:schoolId/calendar-dates
   *
   * CF-05: supports `bsMonth=YYYY-MM` or AD `from`/`to` (or `startDate`/`endDate`),
   * validates `limit` (1..400), and supports `cursor` pagination. Rejects the
   * legacy overloaded `month` parameter.
   */
  @Get('calendar-dates')
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async listCalendarDates(
    @Param('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('bsMonth') bsMonth: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('eventType') eventType: string,
    @Query('isInstructionalDay') isInstructionalDay: string,
    @Query('isHoliday') isHoliday: string,
    @Query('month') month: string,
    @Query('limit') limitRaw: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CalendarDateListResponseDto & { cursor?: string }> {
    if (month !== undefined && month !== '') {
      throw new BadRequestException({
        code: 'INVALID_QUERY_PARAM',
        errorCode: 'INVALID_QUERY_PARAM',
        message: 'The `month` query parameter is no longer supported. Use `bsMonth=YYYY-MM` or AD `from`/`to`.',
      });
    }

    let limit = 100;
    if (limitRaw !== undefined && limitRaw !== '') {
      if (!/^\d+$/.test(limitRaw)) {
        throw new BadRequestException({
          code: 'INVALID_LIMIT',
          errorCode: 'INVALID_LIMIT',
          message: '`limit` must be an integer between 1 and 400.',
        });
      }
      limit = parseInt(limitRaw, 10);
      if (limit < 1 || limit > 400) {
        throw new BadRequestException({
          code: 'INVALID_LIMIT',
          errorCode: 'INVALID_LIMIT',
          message: '`limit` must be an integer between 1 and 400.',
        });
      }
    }

    const context = this.buildContext(tenant, req);
    const result = await this.calendarDateService.listCalendarDates(schoolId, {
      academicYearId,
      bsMonth: bsMonth || undefined,
      from: from || undefined,
      to: to || undefined,
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      eventType: eventType as any,
      isInstructionalDay: isInstructionalDay !== undefined ? isInstructionalDay === 'true' : undefined,
      isHoliday: isHoliday !== undefined ? isHoliday === 'true' : undefined,
      limit,
      cursor: cursor || undefined,
    }, context);

    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      cursor: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Get calendar summary statistics.
   *
   * S0.5: `academicYearId` is optional. When omitted, the service resolves
   * the school's current academic year. If no current AY exists, the call
   * surfaces 404 with `errorCode: NO_CURRENT_AY` from the AY service —
   * not the prior misleading "Academic year not found" message.
   */
  @Get('calendar-dates/stats')
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async getCalendarStats(
    @Param('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CalendarSummaryDto> {
    const context = this.buildContext(tenant, req);
    return this.calendarDateService.getCalendarStats(schoolId, academicYearId, context);
  }

  /**
   * Get single calendar date
   * GET /schools/:schoolId/calendar-dates/:date
   */
  @Get('calendar-dates/:date')
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async getCalendarDate(
    @Param('schoolId') schoolId: string,
    @Param('date') date: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CalendarDateResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.calendarDateService.getCalendarDate(schoolId, date, context);
  }

  /**
   * Create single calendar date
   * POST /schools/:schoolId/calendar-dates
   */
  @Post('calendar-dates')
  @RequirePermission({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' })
  async createCalendarDate(
    @Param('schoolId') schoolId: string,
    @Body() createDto: CreateCalendarDateDtoZ,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CalendarDateResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.calendarDateService.createCalendarDate(schoolId, academicYearId, createDto, context);
  }

  /**
   * Bulk create calendar dates
   * POST /schools/:schoolId/calendar-dates/bulk
   */
  @Post('calendar-dates/bulk')
  @RequirePermission({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' })
  async bulkCreateCalendarDates(
    @Param('schoolId') schoolId: string,
    @Body() body: { academicYearId: string; dates: any[] },
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ created: number }> {
    const context = this.buildContext(tenant, req);
    return this.calendarDateService.bulkCreateCalendarDates(
      schoolId,
      body.academicYearId,
      body.dates,
      context
    );
  }

  /**
   * Update single calendar date
   * PATCH /schools/:schoolId/calendar-dates/:date
   */
  @Patch('calendar-dates/:date')
  @RequirePermission({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' })
  async updateCalendarDate(
    @Param('schoolId') schoolId: string,
    @Param('date') date: string,
    @Body() updateDto: UpdateCalendarDateDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CalendarDateResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.calendarDateService.updateCalendarDate(schoolId, date, updateDto, context);
  }

  /**
   * Bulk update calendar dates
   * POST /schools/:schoolId/calendar-dates/bulk-update
   */
  @Post('calendar-dates/bulk-update')
  @RequirePermission({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' })
  async bulkUpdateCalendarDates(
    @Param('schoolId') schoolId: string,
    @Body() dto: BulkUpdateCalendarDatesDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ updated: number }> {
    const context = this.buildContext(tenant, req);
    return this.calendarDateService.bulkUpdateCalendarDates(schoolId, dto, context);
  }

  // ============================================
  // Calendar Generation (Task 2.5)
  // ============================================

  /**
   * Generate calendar dates for an academic year
   * POST /schools/:schoolId/academic-years/:yearId/generate-calendar
   */
  @Post('academic-years/:yearId/generate-calendar')
  @RequirePermission({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' })
  async generateCalendar(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Body() dto: GenerateCalendarDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ) {
    const context = this.buildContext(tenant, req);
    return this.calendarDateService.generateCalendar(schoolId, yearId, dto, context);
  }

  // ============================================
  // Locale Holiday Data (Ed-Fi CalendarEvent seed)
  // ============================================

  /**
   * Get public holidays for a locale and date range
   * GET /schools/:schoolId/holidays?locale=np&startDate=2026-03-29&endDate=2027-04-01
   *
   * Returns holidays that can be passed to the generate-calendar endpoint.
   * This is a read-only, stateless lookup — no DynamoDB access required.
   */
  @Get('holidays')
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async getHolidaysForLocale(
    @Query('locale') locale: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
  ): Promise<{
    locale: string;
    supported: boolean;
    holidays: Array<{ date: string; name: string; eventType: string }>;
    supportedLocales: string[];
  }> {
    const supported = hasHolidayData(locale || '');
    const holidays = locale && startDate && endDate
      ? getHolidaysForLocale(locale, startDate, endDate)
      : [];

    return {
      locale: locale || '',
      supported,
      holidays,
      supportedLocales: getSupportedHolidayLocales(),
    };
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}
