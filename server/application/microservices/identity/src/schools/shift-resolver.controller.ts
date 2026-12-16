/**
 * Shift Resolver Controller — pilot greenlight C2.2.
 *
 * Single GET endpoint that returns the 5-way day classification for a given
 * school + AD date. Backed by `ShiftResolverService`, which reads the
 * existing CalendarDate row and reduces it via `classifyShiftFromCalendarDate`.
 *
 * Routes
 * ------
 *   GET /schools/:schoolId/shift-profile?date=YYYY-MM-DD
 *
 * Three-way route registration (per repo invariant):
 *   ✓ NestJS controller (this file)
 *   ✓ server/lib/tenant-api-prod.json (sibling PR change)
 *   - nginx: existing /schools prefix block covers it (no change needed)
 */

import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
  Req,
  BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { SHIFT_PROFILE_RANGE_MAX_DAYS } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequestContext } from '../common/entities';
import {
  ShiftResolverService,
  ShiftProfileWithBell,
} from './shift-resolver.service';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** FE#1254 — a `from`/`to` range of real dates, from <= to, at most SHIFT_PROFILE_RANGE_MAX_DAYS days, without `date` or `gradeLevel`. */
export function rangeOf(from: string | undefined, to: string | undefined, date: string | undefined, gradeLevel: string | undefined): [string, string] {
  const refuse = (message: string) => new BadRequestException({ code: 'INVALID_SHIFT_PROFILE_RANGE', message, meta: { from, to } });
  if (date !== undefined || gradeLevel !== undefined) throw refuse('Send `date` (with an optional `gradeLevel`) or `from` and `to`, not both.');
  const real = (d: string | undefined): d is string => !!d && ISO_DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
  if (!real(from) || !real(to)) throw refuse('`from` and `to` must both be real dates, YYYY-MM-DD (AD).');
  if (from > to) throw refuse('`from` must not be after `to`.');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > SHIFT_PROFILE_RANGE_MAX_DAYS) throw refuse(`A range covers at most ${SHIFT_PROFILE_RANGE_MAX_DAYS} days.`);
  return [from, to];
}

@Controller('schools/:schoolId/shift-profile')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ShiftResolverController {
  constructor(private readonly shiftResolverService: ShiftResolverService) {}

  /**
   * Resolve the shift profile for a single date.
   *
   * Response: { date, classification, isInstructionalDay, dayOfWeek,
   *             bellScheduleId?, bellScheduleName?, reason, bell, gradeBells }
   * `gradeLevel=` (#1638 B3/B5) answers with that grade's bell instead.
   * (`shiftProfileResponseSchema` in @aibrains/shared-types).
   *
   * 404 DATE_OUTSIDE_SCHOOL_YEAR for a date outside every academic year.
   *
   * `from=&to=` instead of `date` (FE#1254) answers `{ from, to, items }`, one
   * profile per date inside a year (`shiftProfileRangeResponseSchema`).
   */
  @Get()
  @RequirePermission({
    resource: 'calendar',
    action: 'view',
    schoolIdParam: 'schoolId',
    alternatives: [{ resource: 'scheduling', action: 'view' }],
  })
  async getShiftProfile(
    @Param('schoolId') schoolId: string,
    @Query('date') date: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('gradeLevel') gradeLevel?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<ShiftProfileWithBell | { from: string; to: string; items: ShiftProfileWithBell[] }> {
    if (from !== undefined || to !== undefined) {
      return this.shiftResolverService.resolveRange(schoolId, ...rangeOf(from, to, date, gradeLevel), this.buildContext(tenant, req));
    }
    if (!date) {
      throw new BadRequestException(
        'Missing required query parameter: date=YYYY-MM-DD',
      );
    }
    // Strict ISO YYYY-MM-DD shape — defensive validation here so the
    // service layer can trust the format.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BadRequestException(
        `Invalid date format: "${date}" — expected YYYY-MM-DD (AD)`,
      );
    }

    const context = this.buildContext(tenant, req);
    const grade = gradeLevel?.trim();
    if (grade !== undefined && (grade.length === 0 || grade.length > 40)) {
      throw new BadRequestException('Invalid gradeLevel: 1 to 40 characters');
    }
    return this.shiftResolverService.resolve(schoolId, date, context, grade);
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
