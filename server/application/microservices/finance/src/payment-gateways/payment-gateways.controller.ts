import {
  Controller,
  Get, Put,
  Body, Param,
  UseGuards, Req,
} from '@nestjs/common';
import { Request } from 'express';
import { PaymentGatewaysService } from './payment-gateways.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { SaveCounterMethodsDtoZ, SaveGatewayConfigDtoZ } from '../common/dto/zod-dtos';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { CounterMethodsEditorGuard } from './counter-methods-editor.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import type { CounterMethodsResponse, PaymentGateway, PaymentGatewayPublicConfig, PaymentGatewayConfig } from '@aibrains/shared-types';

@Controller('finance/schools/:schoolId/payment-gateways')
@UseGuards(JwtAuthGuard)
export class PaymentGatewaysController {
  constructor(private readonly paymentGatewaysService: PaymentGatewaysService) {}

  /**
   * GET /finance/schools/:schoolId/payment-gateways
   * Public: list enabled gateways (no credentials).
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async listEnabled(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<PaymentGatewayPublicConfig[]> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentGatewaysService.listEnabled(schoolId, context);
  }

  /**
   * GET /finance/schools/:schoolId/payment-gateways/admin
   * Admin: list all gateways with masked credentials.
   */
  @Get('admin')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async listAll(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<PaymentGatewayConfig[]> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentGatewaysService.listAll(schoolId, context);
  }

  /**
   * GET /finance/schools/:schoolId/payment-gateways/counter-methods
   * #2358 — the counter ways of paying (cash, cheque, bank transfer) the
   * school takes. Finance staff; answers with all on while the switch is off.
   */
  @Get('counter-methods')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getCounterMethods(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<CounterMethodsResponse> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentGatewaysService.getCounterMethods(schoolId, context);
  }

  /**
   * PUT /finance/schools/:schoolId/payment-gateways/counter-methods
   * #2358 — TenantAdmin, Principal or Accountant. Declared before `:gateway`
   * so Nest does not read `counter-methods` as a gateway name.
   */
  @Put('counter-methods')
  @UseGuards(FinanceFlagGuard('finCounterMethods'), PermissionGuard, FinanceStaffGuard, CounterMethodsEditorGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async saveCounterMethods(
    @Param('schoolId') schoolId: string,
    @Body() dto: SaveCounterMethodsDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<CounterMethodsResponse> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentGatewaysService.saveCounterMethods(schoolId, dto, context);
  }

  /**
   * PUT /finance/schools/:schoolId/payment-gateways/:gateway
   * Admin: save/update gateway configuration.
   */
  @Put(':gateway')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async save(
    @Param('schoolId') schoolId: string,
    @Param('gateway') gateway: PaymentGateway,
    @Body() dto: SaveGatewayConfigDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<PaymentGatewayConfig> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentGatewaysService.save(schoolId, gateway, dto, context);
  }
}
