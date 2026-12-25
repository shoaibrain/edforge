import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { HealthRoomService } from './health-room.service';
import { HealthMedicineService } from './health-medicine.service';
import {
  AcknowledgeHealthVisitDto, CreateHealthVisitDto, HealthDayQueryDto, HealthFamilyQueryDto, HealthPresenceQueryDto, HealthSchoolQueryDto,
  UpdateHealthVisitDto, VoidHealthVisitDto, SetHealthRoomDto, setHealthRoomSchema, type HealthRoomSetup,
  CreateFamilyMedicineOrderDto, CreateMedicineOrderDto, EndMedicineOrderDto, GiveDoseDto, VoidDoseDto,
  createFamilyMedicineOrderSchema, createMedicineOrderSchema, endMedicineOrderSchema, giveDoseSchema, voidDoseSchema,
  type FamilyMedicine, type GivenDose, type MedicineDue, type MedicineOrder,
  acknowledgeHealthVisitSchema, createHealthVisitSchema, updateHealthVisitSchema, voidHealthVisitSchema,
  type FamilyHealthVisit, type HealthDay, type HealthPresence, type HealthVisit,
} from './health-room.dto';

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

/**
 * #2384 — the health room. Staff routes need a `health-records:*` permission;
 * the service then decides which view the role gets. A teacher's presence
 * route and the two family routes are signed-in only (a teacher and a parent
 * hold no health permission) and are narrowed in the service; they are listed
 * in scripts/audit/authz-allowlist.txt.
 */
@Controller('academics/health-room')
@UseGuards(JwtAuthGuard)
export class HealthRoomController {
  constructor(private readonly healthRoom: HealthRoomService, private readonly medicine: HealthMedicineService) {}

  /** GET /academics/health-room?schoolId=&date= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'view' })
  async day(@Query() q: HealthDayQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthDay> {
    return this.healthRoom.day(q, contextOf(tenant, req));
  }

  /** GET /academics/health-room/presence?schoolId=&sectionId= */
  @Get('presence')
  async presence(@Query() q: HealthPresenceQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthPresence> {
    return this.healthRoom.presence(q, contextOf(tenant, req));
  }

  /** GET /academics/health-room/family?studentId= */
  @Get('family')
  async familyList(@Query() q: HealthFamilyQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ items: FamilyHealthVisit[] }> {
    return this.healthRoom.familyList(q.studentId, contextOf(tenant, req));
  }

  @Put('room')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(setHealthRoomSchema, 'health_room.setRoom')
  async setRoom(@Body() dto: SetHealthRoomDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthRoomSetup> {
    return this.healthRoom.setRoom(dto, contextOf(tenant, req));
  }

  @Post('visits')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'create' })
  @StrictBody(createHealthVisitSchema, 'health_room.create')
  async create(@Body() dto: CreateHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.create(dto, contextOf(tenant, req));
  }

  /** GET /academics/health-room/visits/:visitId?schoolId= */
  @Get('visits/:visitId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'view' })
  async get(@Param('visitId', ParseUUIDPipe) visitId: string, @Query() q: HealthSchoolQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.get(q.schoolId, visitId, contextOf(tenant, req));
  }

  @Patch('visits/:visitId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(updateHealthVisitSchema, 'health_room.update')
  async update(@Param('visitId', ParseUUIDPipe) visitId: string, @Body() dto: UpdateHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.update(visitId, dto, contextOf(tenant, req));
  }

  @Post('visits/:visitId/void')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(voidHealthVisitSchema, 'health_room.void')
  async voidVisit(@Param('visitId', ParseUUIDPipe) visitId: string, @Body() dto: VoidHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.voidVisit(visitId, dto, contextOf(tenant, req));
  }

  @Post('visits/:visitId/acknowledge')
  @StrictBody(acknowledgeHealthVisitSchema, 'health_room.acknowledge')
  async acknowledge(@Param('visitId', ParseUUIDPipe) visitId: string, @Body() dto: AcknowledgeHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyHealthVisit> {
    return this.healthRoom.acknowledge(visitId, dto.studentId, contextOf(tenant, req));
  }

  @Get('medicine')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'view' })
  async medicineDue(@Query() q: HealthDayQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MedicineDue> {
    return this.medicine.due(q, contextOf(tenant, req));
  }

  @Post('orders')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'create' })
  @StrictBody(createMedicineOrderSchema, 'health_room.writeOrder')
  async writeOrder(@Body() dto: CreateMedicineOrderDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MedicineOrder> {
    return this.medicine.create(dto, contextOf(tenant, req));
  }

  @Post('orders/:orderId/end')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(endMedicineOrderSchema, 'health_room.endOrder')
  async endOrder(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: EndMedicineOrderDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MedicineOrder> {
    return this.medicine.end(orderId, dto, contextOf(tenant, req));
  }

  @Post('orders/:orderId/doses')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'create' })
  @StrictBody(giveDoseSchema, 'health_room.giveDose')
  async giveDose(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: GiveDoseDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GivenDose> {
    return this.medicine.give(orderId, dto, contextOf(tenant, req));
  }

  @Post('orders/:orderId/doses/:doseId/void')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(voidDoseSchema, 'health_room.voidDose')
  async voidDose(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('doseId', ParseUUIDPipe) doseId: string, @Body() dto: VoidDoseDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GivenDose> {
    return this.medicine.voidDose(orderId, doseId, dto, contextOf(tenant, req));
  }

  @Get('family/medicine')
  async familyMedicine(@Query() q: HealthFamilyQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyMedicine> {
    return this.medicine.familyList(q.studentId, contextOf(tenant, req));
  }

  @Post('family/medicine')
  @StrictBody(createFamilyMedicineOrderSchema, 'health_room.familyOrder')
  async familyOrder(@Body() dto: CreateFamilyMedicineOrderDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MedicineOrder> {
    return this.medicine.familyCreate(dto, contextOf(tenant, req));
  }

  @Post('family/medicine/:orderId/end')
  @StrictBody(acknowledgeHealthVisitSchema, 'health_room.familyEndOrder')
  async familyEndOrder(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: AcknowledgeHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MedicineOrder> {
    return this.medicine.familyEnd(orderId, dto.studentId, contextOf(tenant, req));
  }
}
