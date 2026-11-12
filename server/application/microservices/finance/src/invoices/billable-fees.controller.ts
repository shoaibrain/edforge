import { BadRequestException, Controller, ForbiddenException, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission, type TenantContext } from '@app/auth';
import type { BillableFeesResponse } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { IdentityClientService } from '../common/services/identity-client.service';
import { buildRequestContext } from '../common/entities/base.entity';
import { InvoicesService } from './invoices.service';

/**
 * `GET /finance/schools/:schoolId/students/:studentId/billable-fees` — what
 * the server would let this student be billed this year, fee by fee: whether
 * each active fee applies (grade, enrollment type), whether it is already
 * billed, whether it bills at enrollment, and whether an agreement covers it.
 *
 * Staff only, like generation: it describes what can be billed to a family.
 */
@Controller('finance/schools/:schoolId/students/:studentId/billable-fees')
@UseGuards(JwtAuthGuard)
export class BillableFeesController {
  constructor(
    private readonly invoicesService: InvoicesService,
    private readonly identityClient: IdentityClientService,
  ) {}

  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async getBillableFees(
    @Param('schoolId') schoolId: string,
    @Param('studentId') studentId: string,
    @Query('academicYear') academicYear: string,
    @Query('billingPeriod') billingPeriod: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BillableFeesResponse> {
    if (!academicYear) {
      throw new BadRequestException('academicYear is required');
    }
    const context = buildRequestContext(tenant, req, schoolId);
    if (tenant.globalRole !== 'TenantAdmin') {
      const role = (await this.identityClient.getUserRole(tenant.userId, schoolId, context))?.role;
      if (role === 'Parent' || role === 'Student') {
        throw new ForbiddenException('Reading billable fees requires staff access');
      }
    }
    return this.invoicesService.getBillableFees(
      schoolId,
      studentId,
      { academicYear, billingPeriod: billingPeriod || undefined },
      context,
    );
  }
}
