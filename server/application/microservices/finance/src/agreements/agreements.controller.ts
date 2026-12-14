/**
 * Agreements Controllers — EPIC-FB Sprint FB-2.6 (+ FB-3.5 activate,
 * FB-3.6 versions)
 *
 * School-scoped CRUD + lifecycle under
 * `/finance/schools/:schoolId/agreements`, plus the student-scoped read
 * `GET /finance/students/:studentId/agreements` (schoolId as query param,
 * mirroring the finance payment-detail routes).
 *
 * Permissions: EVERY route — including reads — requires `billing:manage`
 * (owner decision FB-2.0b, 2026-07-04: negotiated pricing is sensitive;
 * `billing:view` alone does NOT expose agreement terms). Do NOT "fix"
 * reads down to billing:view. The one exception is the redacted student
 * summary (AG-D7): finance staff + billing:view.
 *
 * Feature flag: BillingAgreementsFlagGuard 404s every route when
 * `BILLING_AGREEMENTS_ENABLED === 'false'`.
 *
 * Three-way handoff (per CLAUDE.md): controllers (here) + API GW spec
 * (tenant-api-prod.json — registered by the follow-up package) + nginx
 * `^/finance` (existing prefix — no nginx.template change).
 */

import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { AgreementsService } from './agreements.service';
import { BillingAgreementsFlagGuard } from './billing-agreements-flag.guard';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import {
  ActivateAgreementDtoZ,
  CancelAgreementDtoZ,
  EndAgreementDtoZ,
  CreateBillingAgreementDtoZ,
  UpdateBillingAgreementDtoZ,
} from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import type {
  AgreementStandard,
  AgreementsSummary,
  AgreementStatus,
  BillingAgreement,
  BillingAgreementDetail,
  BillingAgreementListCounts,
  StudentAgreementSummaryResponse,
} from '@aibrains/shared-types';

const STANDINGS = ['behind', 'notBilledYet', 'ending'] as const;
const SORTS = ['owed', 'endDate', 'concession', 'newest'] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** #1487 — the list's extra filters and sort; undefined when none is present. A bad value is a 400 INVALID_VIEW. */
export function parseAgreementListView(q: Record<string, string | undefined>) {
  const { standing, endsBefore, gradeLevel, studentId, sort, endingDays } = q;
  if (!standing && !endsBefore && !gradeLevel && !studentId && !sort) return undefined;
  const bad = (message: string) => new BadRequestException({ code: FinanceErrors.INVALID_VIEW, message });
  if (standing && !(STANDINGS as readonly string[]).includes(standing)) throw bad(`standing must be one of ${STANDINGS.join(', ')}`);
  if (sort && !(SORTS as readonly string[]).includes(sort)) throw bad(`sort must be one of ${SORTS.join(', ')}`);
  if (endsBefore && !DAY.test(endsBefore)) throw bad('endsBefore must be YYYY-MM-DD');
  const days = endingDays ? parseInt(endingDays, 10) : undefined;
  if (endingDays && !(days! >= 0)) throw bad('endingDays must be a number of days');
  return {
    standing: standing as (typeof STANDINGS)[number] | undefined,
    sort: sort as (typeof SORTS)[number] | undefined,
    endsBefore: endsBefore || undefined,
    gradeLevel: gradeLevel || undefined,
    studentId: studentId || undefined,
    endingDays: days,
  };
}

@Controller('finance/schools/:schoolId/agreements')
@UseGuards(JwtAuthGuard, BillingAgreementsFlagGuard)
export class AgreementsController {
  constructor(private readonly agreementsService: AgreementsService) {}

  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  // billing:manage even though this is a create — FB-2.0b.
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreateBillingAgreementDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    // #1488 — `preview=true` writes nothing and answers the standard-against-agreed figures for the body's terms.
    @Query('preview') preview?: string,
  ): Promise<BillingAgreement | AgreementStandard> {
    const context = buildRequestContext(tenant, req, schoolId);
    if (preview === 'true') {
      const { studentIds, coveredFeeTypes, effectiveFrom, effectiveTo, terms } = dto;
      return this.agreementsService.previewStandard(schoolId, { studentIds, coveredFeeTypes, effectiveFrom, effectiveTo, terms }, context);
    }
    return this.agreementsService.create(schoolId, dto, context);
  }

  @Get()
  @UseGuards(PermissionGuard)
  // billing:manage even for reads — FB-2.0b.
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('status') status: AgreementStatus | undefined,
    @Query('familyId') familyId: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    // A student name or number; matches agreements naming that student.
    @Query('search') search?: string,
    // #1486 — `view=summary` answers the school-wide band instead of the list.
    @Query('view') view?: string,
    // #1487 — filters and sort; any of them reads every agreement and pages by offset.
    @Query() query: Record<string, string | undefined> = {},
  ): Promise<{
    items: BillingAgreement[];
    lastEvaluatedKey?: string;
    hasMore: boolean;
    partial?: boolean;
    summary?: BillingAgreementListCounts;
  } | AgreementsSummary> {
    const context = buildRequestContext(tenant, req, schoolId);
    if (view !== undefined && view !== '') {
      if (view !== 'summary') {
        throw new BadRequestException({ code: FinanceErrors.INVALID_VIEW, message: `Unknown view "${view}"; expected "summary".` });
      }
      return this.agreementsService.schoolSummary(schoolId, context);
    }
    const viewOptions = parseAgreementListView(query);
    if (viewOptions) {
      return this.agreementsService.listView(schoolId, context, {
        ...viewOptions, status, familyId, search, limit: limit ? parseInt(limit, 10) : 50, cursor,
      });
    }
    return this.agreementsService.list(schoolId, context, {
      status,
      familyId,
      search,
      limit: limit ? parseInt(limit, 10) : 50,
      cursor,
    });
  }

  @Get(':agreementId')
  @UseGuards(PermissionGuard)
  // billing:manage even for reads — FB-2.0b.
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async get(
    @Param('schoolId') schoolId: string,
    @Param('agreementId') agreementId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingAgreementDetail> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.agreementsService.getDetail(schoolId, agreementId, context);
  }

  @Get(':agreementId/versions')
  @UseGuards(PermissionGuard)
  // billing:manage even for reads — FB-2.0b.
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async getVersionHistory(
    @Param('schoolId') schoolId: string,
    @Param('agreementId') agreementId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: BillingAgreement[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    const items = await this.agreementsService.getVersionHistory(schoolId, agreementId, context);
    return { items };
  }

  @Patch(':agreementId')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async update(
    @Param('schoolId') schoolId: string,
    @Param('agreementId') agreementId: string,
    @Body() dto: UpdateBillingAgreementDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingAgreement> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.agreementsService.update(schoolId, agreementId, dto, context);
  }

  @Post(':agreementId/cancel')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async cancel(
    @Param('schoolId') schoolId: string,
    @Param('agreementId') agreementId: string,
    @Body() dto: CancelAgreementDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingAgreement> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.agreementsService.cancel(schoolId, agreementId, dto, context);
  }

  @Post(':agreementId/end')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async end(
    @Param('schoolId') schoolId: string,
    @Param('agreementId') agreementId: string,
    @Body() dto: EndAgreementDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ) {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.agreementsService.end(schoolId, agreementId, dto, context);
  }

  @Post(':agreementId/activate')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async activate(
    @Param('schoolId') schoolId: string,
    @Param('agreementId') agreementId: string,
    @Body() dto: ActivateAgreementDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingAgreement> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.agreementsService.activate(schoolId, agreementId, dto, context);
  }
}

@Controller('finance/students/:studentId/agreements')
@UseGuards(JwtAuthGuard, BillingAgreementsFlagGuard)
export class StudentAgreementsController {
  constructor(private readonly agreementsService: AgreementsService) {}

  /**
   * GET /finance/students/:studentId/agreements?schoolId=…&status=…
   * schoolId as query param mirrors `GET /finance/payments/:paymentId`.
   */
  @Get()
  @UseGuards(PermissionGuard)
  // billing:manage even for reads — FB-2.0b.
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async listForStudent(
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('status') status: AgreementStatus | undefined,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: BillingAgreement[] }> {
    // TenantAdmin bypasses PermissionGuard's schoolId extraction; without
    // this check a missing ?schoolId= silently returns {items: []}
    // (pointer filter matches nothing). Mirrors academics' student-family
    // route (review P3-4).
    if (!schoolId) {
      throw new BadRequestException('schoolId query parameter is required');
    }
    const context = buildRequestContext(tenant, req, schoolId);
    return this.agreementsService.listForStudent(studentId, schoolId, context, { status });
  }

  /**
   * FIN-AG.10 — GET /finance/students/:studentId/agreements/summary?schoolId=
   * AG-D7: finance staff AND billing:view (Staff, Parent and Student also
   * hold billing:view, so FinanceStaffGuard is what keeps them out). The
   * response is redacted to this student's share; full terms stay at
   * billing:manage on the route above.
   */
  @Get('summary')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async summaryForStudent(
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<StudentAgreementSummaryResponse> {
    if (!schoolId) {
      throw new BadRequestException('schoolId query parameter is required');
    }
    const context = buildRequestContext(tenant, req, schoolId);
    return this.agreementsService.getStudentSummary(studentId, schoolId, context);
  }
}
