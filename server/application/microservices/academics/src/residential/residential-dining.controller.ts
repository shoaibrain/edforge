/**
 * #1947 — dining under `/academics/schools/:schoolId/...`, behind `acadDining`
 * and the residential gate (school administration with whole-school access).
 */
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { MealHeadcountResponseDto, MealPlanResponseDto, MealSheetResponseDto, MealSubscriptionResponseDto } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import {
  CreateMealPlanDtoZ,
  EndMealSubscriptionDtoZ,
  ListMealSubscriptionsQueryDtoZ,
  MealHeadcountQueryDtoZ,
  SaveMealServiceDtoZ,
  SetMealSubscriptionDtoZ,
  UpdateMealPlanDtoZ,
} from '../common/dto/zod-dtos';
import { contextOf } from './residential.controller';
import { ResidentialDiningService } from './residential-dining.service';

@Controller('academics/schools/:schoolId')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ResidentialDiningController {
  constructor(private readonly dining: ResidentialDiningService) {}

  @Get('meal-plans')
  @RequirePermission({ resource: 'students', action: 'view' })
  listPlans(@Param('schoolId', ParseUUIDPipe) schoolId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MealPlanResponseDto[]> {
    return this.dining.listPlans(schoolId, contextOf(tenant, req));
  }

  @Post('meal-plans')
  @RequirePermission({ resource: 'students', action: 'edit' })
  createPlan(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Body() dto: CreateMealPlanDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MealPlanResponseDto> {
    return this.dining.createPlan(schoolId, dto, contextOf(tenant, req));
  }

  @Patch('meal-plans/:mealPlanId')
  @RequirePermission({ resource: 'students', action: 'edit' })
  updatePlan(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('mealPlanId', ParseUUIDPipe) mealPlanId: string,
    @Body() dto: UpdateMealPlanDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<MealPlanResponseDto> {
    return this.dining.updatePlan(schoolId, mealPlanId, dto, contextOf(tenant, req));
  }

  @Get('meal-subscriptions')
  @RequirePermission({ resource: 'students', action: 'view' })
  listSubscriptions(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Query() query: ListMealSubscriptionsQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MealSubscriptionResponseDto[]> {
    return this.dining.listSubscriptions(schoolId, query, contextOf(tenant, req));
  }

  @Put('meal-subscriptions/:studentId')
  @RequirePermission({ resource: 'students', action: 'edit' })
  setSubscription(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Body() dto: SetMealSubscriptionDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<MealSubscriptionResponseDto> {
    return this.dining.setSubscription(schoolId, studentId, dto, contextOf(tenant, req));
  }

  @Post('meal-subscriptions/:studentId/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ resource: 'students', action: 'edit' })
  endSubscription(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Body() dto: EndMealSubscriptionDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<MealSubscriptionResponseDto> {
    return this.dining.endSubscription(schoolId, studentId, dto, contextOf(tenant, req));
  }

  @Get('meals/:date/:meal')
  @RequirePermission({ resource: 'students', action: 'view' })
  sheet(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('date') date: string, @Param('meal') meal: string,
    @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<MealSheetResponseDto> {
    return this.dining.sheet(schoolId, date, meal, contextOf(tenant, req));
  }

  @Put('meals/:date/:meal')
  @RequirePermission({ resource: 'students', action: 'edit' })
  serve(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('date') date: string, @Param('meal') meal: string,
    @Body() dto: SaveMealServiceDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<MealSheetResponseDto> {
    return this.dining.serve(schoolId, date, meal, dto, contextOf(tenant, req));
  }

  @Get('meal-headcount')
  @RequirePermission({ resource: 'students', action: 'view' })
  headcount(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Query() query: MealHeadcountQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MealHeadcountResponseDto> {
    return this.dining.headcount(schoolId, query, contextOf(tenant, req));
  }
}
