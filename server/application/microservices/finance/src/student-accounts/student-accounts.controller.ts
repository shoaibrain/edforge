import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode, HttpStatus, Param, Post, Put, Query,
  UseGuards, Req, Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import {
  StudentAccountsService,
  type EnrollmentFilter,
  type StudentAccountListResult,
} from './student-accounts.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { StatementsService } from '../statements/statements.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { IdentityClientService } from '../common/services/identity-client.service';
import { Idempotent } from '../common/interceptors/idempotent.interceptor';
import { OpeningBalanceImportDtoZ, SetOpeningBalanceDtoZ } from '../common/dto/zod-dtos';
import type { OpeningBalanceImportResultDto } from '@aibrains/shared-types';
import { buildRequestContext } from '../common/entities/base.entity';
import { parseYearDuesQuery } from './year-dues';
import { billingAccountEntityToDto } from '../common/mappers/billing-account.mapper';
import { studentAccountsListQuerySchema } from '@aibrains/shared-types';
import type {
  StudentAccountSummary,
  BillingAccount,
  StudentLedgerEntry,
  AccountStatement,
} from '@aibrains/shared-types';

/** `enrollment` on the account list and summary: absent, or `active`; anything else is a 400. */
export function parseEnrollmentFilter(raw: unknown): EnrollmentFilter | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'active') return 'active';
  throw new BadRequestException({
    code: FinanceErrors.INVALID_ENROLLMENT_FILTER,
    message: 'Unknown enrollment filter; the only value is "active".',
  });
}

const rankingQuerySchema = studentAccountsListQuerySchema.pick({
  sort: true, minDaysLate: true, include: true,
  late: true, over60: true, previousDues: true, gradeLevel: true, familyId: true, onAgreement: true, neverPaid: true, view: true, classSectionYear: true,
});

/** `sort`, `minDaysLate` and `include` on the account list; an empty value is absent, anything invalid a 400. */
export function parseRankingQuery(raw: Record<string, unknown>) {
  const blankToUndefined = (v: unknown) => (v === '' || v === 'false' ? undefined : v);
  const result = rankingQuerySchema.safeParse(Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, blankToUndefined(v)])));
  if (!result.success) {
    throw new BadRequestException({ message: 'Invalid student-accounts query', errors: result.error.issues });
  }
  return result.data;
}

@Controller('finance/schools/:schoolId/student-accounts')
@UseGuards(JwtAuthGuard)
export class StudentAccountsController {
  constructor(
    private readonly studentAccountsService: StudentAccountsService,
    private readonly statementsService: StatementsService,
    private readonly identityClient: IdentityClientService,
  ) {}

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    /**
     * Resolves THIS student's account by key — one GetItem, independent of
     * page size and alphabetical position.
     */
    @Query('studentId') studentId: string,
    @Query('hasOutstandingBalance') hasOutstandingBalance: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    /** Student name or student number (at least two characters); pages through every match. */
    @Query('search') search?: string,
    /** `active`: only students the school's roster has as active. */
    @Query('enrollment') enrollment?: unknown,
    /** `overdueAmount` | `daysLate`: one ranked page of the accounts with money past due. */
    @Query('sort') sort?: unknown,
    /** With `sort`: only accounts at least this many days late. */
    @Query('minDaysLate') minDaysLate?: unknown,
    /** `payerContact`: each row's payer contact from academics. */
    @Query('include') include?: unknown,
    /** #1495 filters, each `true`; `gradeLevel` and `familyId` take a value. */
    @Query() query: Record<string, unknown> = {},
  ): Promise<StudentAccountListResult> {
    if (query.view === 'year-dues') {
      return this.studentAccountsService.yearDues(schoolId, buildRequestContext(tenant, req, schoolId), parseYearDuesQuery({ ...query, limit, cursor })) as unknown as Promise<StudentAccountListResult>;
    }
    const enrollmentFilter = parseEnrollmentFilter(enrollment);
    const { late, over60, previousDues, gradeLevel, familyId, onAgreement, neverPaid, view } = query;
    const { classSectionYear } = query;
    const ranking = parseRankingQuery({ sort, minDaysLate, include, late, over60, previousDues, gradeLevel, familyId, onAgreement, neverPaid, view, classSectionYear });
    const context = buildRequestContext(tenant, req, schoolId);
    if (ranking.view === 'families') {
      return this.studentAccountsService.familiesView(schoolId, context, {
        limit: limit ? parseInt(limit, 10) : undefined,
        cursor,
        enrollment: enrollmentFilter,
      }) as unknown as Promise<StudentAccountListResult>;
    }
    const { view: _view, late: l, over60: o, previousDues: p, onAgreement: a, neverPaid: n, ...rest } = ranking;
    return this.studentAccountsService.list(schoolId, context, {
      studentId: studentId || undefined,
      search,
      hasOutstandingBalance: hasOutstandingBalance === 'true' ? true : undefined,
      enrollment: enrollmentFilter,
      limit: limit ? parseInt(limit, 10) : ranking.sort ? undefined : 50,
      cursor,
      ...rest,
      ...(l ? { late: true } : {}),
      ...(o ? { over60: true } : {}),
      ...(p ? { previousDues: true } : {}),
      ...(a ? { onAgreement: true } : {}),
      ...(n ? { neverPaid: true } : {}),
    });
  }

  /**
   * School-wide account aggregates for the Student Accounts header.
   *
   * MUST stay above `@Get(':accountId')` — Nest matches in declaration
   * order, so a later registration would see "summary" as an accountId.
   */
  @Get('summary')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async summary(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    /** `active`: every figure over the students the school's roster has as active. */
    @Query('enrollment') enrollment?: unknown,
  ): Promise<StudentAccountSummary> {
    const enrollmentFilter = parseEnrollmentFilter(enrollment);
    const context = buildRequestContext(tenant, req, schoolId);
    return this.studentAccountsService.getSummary(schoolId, context, { enrollment: enrollmentFilter });
  }

  @Get(':accountId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async get(
    @Param('schoolId') schoolId: string,
    @Param('accountId') accountId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingAccount> {
    const context = buildRequestContext(tenant, req, schoolId);
    const account = await this.studentAccountsService.getByAccountId(schoolId, accountId, context);

    // Entity-level ownership enforcement
    await this.identityClient.enforceStudentOwnership(account.studentId, schoolId, context);

    return this.studentAccountsService.withPaidThrough(account, schoolId, context);
  }

  /**
   * #1939 — previous dues for many students from one file, with a dry run.
   * POST /finance/schools/:schoolId/student-accounts/opening-balances/import
   * Each row goes through the one-account rule above; a rerun converges.
   */
  @Post('opening-balances/import')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async importOpeningBalances(
    @Param('schoolId') schoolId: string,
    @Body() dto: OpeningBalanceImportDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<OpeningBalanceImportResultDto> {
    return this.studentAccountsService.importOpeningBalances(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }

  /**
   * Pilot Onboarding Hardening Sprint PD.1.5 — set / revise the
   * opening balance (carry-forward of money owed prior to EdForge).
   *
   *   PUT /finance/schools/:schoolId/student-accounts/:accountId/opening-balance
   *
   * - Permission: billing:manage (scoped to the URL's schoolId)
   * - Idempotent: replays the original response for repeat
   *   submissions with the same `Idempotency-Key` header
   * - Cross-school access: 404 (NOT 403) per the established
   *   contract (per CLAUDE.md — UUIDs aren't enumerable across
   *   schools by design); the service's `BILLING_ACCOUNT_NOT_FOUND`
   *   path surfaces here
   * - Validation: body parsed by the global ZodValidationPipe
   *   against `setOpeningBalanceSchema`; service performs defensive
   *   re-validation for internal callers
   */
  @Put(':accountId/opening-balance')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  @Idempotent()
  async setOpeningBalance(
    @Param('schoolId') schoolId: string,
    @Param('accountId') accountId: string,
    @Body() dto: SetOpeningBalanceDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingAccount> {
    const context = buildRequestContext(tenant, req, schoolId);

    // Cross-school 404 contract — service-layer enforcement (Phase D
    // P1.1 fix): the service compares `lookup.schoolId` against the
    // URL `schoolId` BEFORE any mutation. The @RequirePermission guard
    // (above) only authorizes against the URL schoolId; without the
    // service-layer check, an operator with manage permission on
    // school A could pass an accountId from school B (same tenant) and
    // silently mutate B's data. Passing `schoolId` through explicitly
    // makes the boundary auditable.
    const result = await this.studentAccountsService.setOpeningBalance(
      schoolId,
      accountId,
      dto.amount,
      dto.asOf,
      dto.note,
      context,
      { confirmExistingHistory: dto.confirmExistingHistory, expectedAmount: dto.expectedAmount },
    );

    // PD.1.6 mapper passes through opening-balance fields + computes
    // openingBalanceRemaining. In PD.1 no settlements exist yet, so
    // remaining = openingBalance. PD.2 enriches with the settled
    // amount via the optional 2nd arg.
    return billingAccountEntityToDto(result.account);
  }

  @Get(':accountId/ledger')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getLedger(
    @Param('schoolId') schoolId: string,
    @Param('accountId') accountId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ items: StudentLedgerEntry[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const context = buildRequestContext(tenant, req, schoolId);

    // Enforce ownership: get the account to check studentId
    const account = await this.studentAccountsService.getByAccountId(schoolId, accountId, context);
    await this.identityClient.enforceStudentOwnership(account.studentId, schoolId, context);

    return this.studentAccountsService.getLedger(accountId, account.studentId, context, {
      limit: limit ? parseInt(limit, 10) : 50,
      cursor,
    });
  }

  /**
   * Statement of account for `[from, to]` (inclusive). Both default when
   * omitted: `to` to today, `from` to the first of that month.
   *
   * The detailed history behind a balance. An issued invoice prints the
   * balance brought forward as a single figure; neither document charges it
   * again. EdForge bills open-item: the original invoices stay the things
   * actually owed.
   */
  @Get(':accountId/statement')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getStatement(
    @Param('schoolId') schoolId: string,
    @Param('accountId') accountId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<AccountStatement> {
    const context = buildRequestContext(tenant, req, schoolId);

    const account = await this.studentAccountsService.getByAccountId(schoolId, accountId, context);
    await this.identityClient.enforceStudentOwnership(account.studentId, schoolId, context);

    return this.statementsService.getStatement(schoolId, accountId, context, { from, to });
  }

  /**
   * The same statement as a PDF.
   *
   * `inline` so a browser renders it in-tab; `no-store` because the embedded
   * logo arrives via a short-TTL presigned URL and these bytes carry a
   * family's balance — neither belongs in a shared cache.
   */
  @Get(':accountId/statement/pdf')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getStatementPdf(
    @Param('schoolId') schoolId: string,
    @Param('accountId') accountId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const context = buildRequestContext(tenant, req, schoolId);

    // Ownership check BEFORE the render, so a 403-bound request never spends
    // render budget — mirrors the invoice PDF endpoint.
    const account = await this.studentAccountsService.getByAccountId(schoolId, accountId, context);
    await this.identityClient.enforceStudentOwnership(account.studentId, schoolId, context);

    const { buffer, statement } = await this.statementsService.getStatementPdf(
      schoolId,
      accountId,
      context,
      { from, to },
    );

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="statement-${accountId}-${statement.periodTo}.pdf"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, no-store',
    });
    res.send(buffer);
  }
}
