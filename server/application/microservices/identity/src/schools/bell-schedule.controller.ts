/**
 * Bell Schedule Controller - REST endpoints
 *
 * Routes: /schools/:schoolId/bell-schedules
 */

import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Request } from 'express';
import { BellScheduleService } from './bell-schedule.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import {
  CreateBellScheduleDtoZ,
  UpdateBellScheduleDtoZ,
  ApplyBellSchedulePresetDtoZ,
} from '../common/dto/zod-dtos';
import type {
  BellScheduleResponseDto,
  BellScheduleListResponseDto,
  DayRoutineResponseDto,
  DayRoutineListResponseDto,
} from '@aibrains/shared-types';
import { bellScheduleListQuerySchema } from '@aibrains/shared-types';
import { createZodDto, ZodValidationException } from 'nestjs-zod';
import type { ZodTypeAny, z } from 'zod';
import { createDayRoutineSchema, updateDayRoutineSchema, dayRoutineListQuerySchema } from '@aibrains/shared-types';
import { DayRoutineService } from './day-routine.service';
import { RequestContext } from '../common/entities';

export class BellScheduleListQueryDtoZ extends createZodDto(bellScheduleListQuerySchema) {}

/**
 * `?kind=routine` serves the school's hostel/school day routines (#1692) on the
 * bell-schedule routes: API Gateway is near its resource-node limit, so routines
 * share these nodes instead of adding their own. A routine is never a bell.
 */
const ROUTINE = 'routine';

function parseWith<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ZodValidationException(parsed.error);
  return parsed.data;
}

@Controller('schools/:schoolId/bell-schedules')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BellScheduleController {
  constructor(
    private readonly bellScheduleService: BellScheduleService,
    private readonly routines: DayRoutineService,
  ) {}

  /**
   * Create bell schedule
   * POST /schools/:schoolId/bell-schedules
   */
  @Post()
  @RequirePermission({ resource: 'scheduling', action: 'create', schoolIdParam: 'schoolId' })
  async createBellSchedule(
    @Param('schoolId') schoolId: string,
    @Body() body: unknown,
    @Query('kind') kind: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BellScheduleResponseDto | DayRoutineResponseDto> {
    const context = this.buildContext(tenant, req);
    if (kind === ROUTINE) return this.routines.create(schoolId, parseWith(createDayRoutineSchema, body), context);
    return this.bellScheduleService.createBellSchedule(schoolId, parseWith(CreateBellScheduleDtoZ.schema, body), context);
  }

  /**
   * Apply an archetype-supplied bell-schedule preset (C3.4 + C3.5).
   * POST /schools/:schoolId/bell-schedules/preset
   *
   * Body: { type: 'academic' | 'exam_day', effectiveDate, ...overrides }
   * Resolves the tenant's archetype, builds a BellSchedule from
   * ARCHETYPE_BELL_PRESETS, persists it. Operator can edit afterward.
   */
  @Post('preset')
  @RequirePermission({ resource: 'scheduling', action: 'create', schoolIdParam: 'schoolId' })
  async applyPreset(
    @Param('schoolId') schoolId: string,
    @Body() dto: ApplyBellSchedulePresetDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BellScheduleResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.bellScheduleService.applyPreset(schoolId, dto, context);
  }

  /**
   * List bell schedules for school
   * GET /schools/:schoolId/bell-schedules[?effectiveOn=YYYY-MM-DD] — every page.
   */
  @Get()
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async listBellSchedules(
    @Param('schoolId') schoolId: string,
    @Query() query: BellScheduleListQueryDtoZ,
    @Query() rawQuery: Record<string, unknown>,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BellScheduleListResponseDto | DayRoutineListResponseDto> {
    const context = this.buildContext(tenant, req);
    if (rawQuery.kind === ROUTINE) return this.routines.list(schoolId, parseWith(dayRoutineListQuerySchema, rawQuery), context);
    const result = await this.bellScheduleService.listBellSchedules(schoolId, context, { effectiveOn: query.effectiveOn });
    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Get bell schedule by ID
   * GET /schools/:schoolId/bell-schedules/:bellScheduleId
   */
  @Get(':bellScheduleId')
  @RequirePermission({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' })
  async getBellSchedule(
    @Param('schoolId') schoolId: string,
    @Param('bellScheduleId') bellScheduleId: string,
    @Query('kind') kind: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BellScheduleResponseDto | DayRoutineResponseDto> {
    const context = this.buildContext(tenant, req);
    if (kind === ROUTINE) return this.routines.get(schoolId, bellScheduleId, context);
    return this.bellScheduleService.getBellSchedule(schoolId, bellScheduleId, context);
  }

  /**
   * Update bell schedule
   * PATCH /schools/:schoolId/bell-schedules/:bellScheduleId
   */
  @Patch(':bellScheduleId')
  @RequirePermission({ resource: 'scheduling', action: 'edit', schoolIdParam: 'schoolId' })
  async updateBellSchedule(
    @Param('schoolId') schoolId: string,
    @Param('bellScheduleId') bellScheduleId: string,
    @Body() body: unknown,
    @Query('kind') kind: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BellScheduleResponseDto | DayRoutineResponseDto> {
    const context = this.buildContext(tenant, req);
    if (kind === ROUTINE) return this.routines.update(schoolId, bellScheduleId, parseWith(updateDayRoutineSchema, body), context);
    return this.bellScheduleService.updateBellSchedule(
      schoolId,
      bellScheduleId,
      parseWith(UpdateBellScheduleDtoZ.schema, body),
      context,
    );
  }

  /**
   * Delete bell schedule
   * DELETE /schools/:schoolId/bell-schedules/:bellScheduleId
   */
  @Delete(':bellScheduleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission({ resource: 'scheduling', action: 'delete', schoolIdParam: 'schoolId' })
  async deleteBellSchedule(
    @Param('schoolId') schoolId: string,
    @Param('bellScheduleId') bellScheduleId: string,
    @Query('kind') kind: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    const context = this.buildContext(tenant, req);
    if (kind === ROUTINE) return this.routines.remove(schoolId, bellScheduleId, context);
    return this.bellScheduleService.deleteBellSchedule(schoolId, bellScheduleId, context);
  }

  /**
   * Set bell schedule as default
   * POST /schools/:schoolId/bell-schedules/:bellScheduleId/set-default
   */
  @Post(':bellScheduleId/set-default')
  @RequirePermission({ resource: 'scheduling', action: 'edit', schoolIdParam: 'schoolId' })
  async setDefaultSchedule(
    @Param('schoolId') schoolId: string,
    @Param('bellScheduleId') bellScheduleId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BellScheduleResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.bellScheduleService.setDefaultSchedule(schoolId, bellScheduleId, context);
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
