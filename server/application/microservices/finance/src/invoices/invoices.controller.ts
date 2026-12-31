import { searchTerm, asked } from '@app/common-utils';
import { numberSearch } from '../common/search/finance-search';
import {
  Controller,
  Get, Post, Patch,
  Body, Param, Query, Res,
  UseGuards, Req,
  HttpStatus,
  Logger,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Readable } from 'stream';
import { InvoicesService, PreviewBillingSource, readsGradeIndex, type DraftDuplicatesResponse, type InvoiceDateRange } from './invoices.service';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { financeFlagOn } from '../common/flags/finance-flags';
import { parseInvoiceSort, type InvoiceSort } from './invoice-sort';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission, type TenantContext } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { daysBetween } from '../common/utils/school-days';
import { GenerateInvoiceDtoZ, BulkGenerateInvoiceDtoZ, UpdateInvoiceDtoZ, CreateChargeAdjustmentDtoZ } from '../common/dto/zod-dtos';
import { ZodValidationPipe, createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  bulkPdfExportSchema,
  customLineItemSchema,
  feeAmountsSchema,
  invoiceStatusEnum,
  invoiceTotalsMonthByEnum,
  STUDENT_FEE_ASSIGNMENT_GROUP_MAX,
  type BulkPdfExportDto,
  type InvoiceTotalsMonthBy,
} from '@aibrains/shared-types';
import { buildRequestContext, type IdempotencyClaim, type RequestContext } from '../common/entities/base.entity';
import type {
  BulkGenerateSyncResult,
  BulkPreviewStudentDetail,
  BulkPreviewTotals,
  CustomLineItem,
  Invoice,
  InvoicePreviewResponse,
  InvoiceTotalsResponse,
  InvoicesDueResponse,
} from '@aibrains/shared-types';
import type { InvoiceProvenanceDto } from './invoices.service';
import type { BulkPreviewDuplicate } from './bulk-generate-result';
import { FinanceJobsService } from '../bulk-ops/finance-jobs.service';
import { BulkInvoiceGenerateWorker } from '../bulk-ops/workers/bulk-invoice-generate.worker';
import { BulkInvoicePdfExportWorker } from '../bulk-ops/workers/bulk-invoice-pdf-export.worker';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { ActiveExportAlreadyRunningError } from '../bulk-ops/active-export-already-running.error';
import { BULK_EXPORT_CAPS } from '../bulk-ops/bulk-export-caps';
import { Idempotent } from '../common/interceptors/idempotent.interceptor';

/**
 * Parse the BULK_SYNC_THRESHOLD env var. Returns a positive integer or
 * the default 25 (per Sprint E.3 contract). Bad values log a warning
 * and fall back to default — never throw, so a misconfig can't take
 * the route down.
 *
 * Read on every request rather than module-init so an operator can
 * tune the threshold via task-def env update without an ECS roll.
 * The parse is cheap (one regex on a short string).
 */
export const BULK_SYNC_THRESHOLD_DEFAULT = 25;
export function parseSyncThreshold(): number {
  const raw = process.env.BULK_SYNC_THRESHOLD?.trim();
  if (!raw) return BULK_SYNC_THRESHOLD_DEFAULT;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    console.warn(
      `Invalid BULK_SYNC_THRESHOLD="${raw}" (expected positive integer); ` +
        `using default=${BULK_SYNC_THRESHOLD_DEFAULT}`,
    );
    return BULK_SYNC_THRESHOLD_DEFAULT;
  }
  return parsed;
}

const customLineItemsQuerySchema = z.array(customLineItemSchema).max(10);

/** `customLineItems` on a GET: a URL-encoded JSON array, validated like the bulk-generate body's. */
export function parseCustomLineItemsQuery(raw: string | undefined): CustomLineItem[] | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestException('customLineItems must be a URL-encoded JSON array');
  }
  const result = customLineItemsQuerySchema.safeParse(parsed);
  if (!result.success) {
    throw new BadRequestException({ message: 'Invalid customLineItems', errors: result.error.issues });
  }
  return result.data;
}

/** `?feeAmounts=` on a preview: the same list a bulk run sends in its body. */
export function parseFeeAmountsQuery(raw: string | undefined): Array<{ feeStructureId: string; amount: number }> | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestException('feeAmounts must be a URL-encoded JSON array');
  }
  const result = feeAmountsSchema.safeParse(parsed);
  if (!result.success) {
    throw new BadRequestException({ message: 'Invalid feeAmounts', errors: result.error.issues });
  }
  return result.data as Array<{ feeStructureId: string; amount: number }> | undefined;
}

/**
 * A list on a GET: comma-separated (`?gradeLevels=4,5`), repeated
 * (`?gradeLevels=4&gradeLevels=5`) or both. Values are trimmed, blanks dropped
 * and duplicates removed; a list with no values is `undefined`. Any other shape
 * (`?gradeLevels[a]=4`) is a 400.
 */
export function parseListQuery(name: string, raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = listQueryParts(raw);
  if (!parts) {
    throw new BadRequestException(`${name} must be a comma-separated list or a repeated parameter`);
  }
  const values = new Set(parts.flatMap((part) => part.split(',')).map((value) => value.trim()).filter(Boolean));
  return values.size > 0 ? [...values] : undefined;
}

function listQueryParts(raw: unknown): string[] | undefined {
  if (typeof raw === 'string') return [raw];
  // Express's qs parser hands over a parameter repeated more than 20 times as
  // an object keyed '0', '1', … rather than an array.
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' && raw !== null && Object.keys(raw).every((key) => /^\d+$/.test(key))
      ? Object.values(raw)
      : undefined;
  return items?.every((item) => typeof item === 'string') ? items : undefined;
}

/**
 * `status` on an invoice list: one status, or a comma list or repeated
 * parameter (`issued,partially_paid,overdue`) whose values must each be an
 * invoice status (400 INVALID_INVOICE_STATUS). A single value is checked only
 * when `strict`: on the list it keeps its old meaning, where an unknown one
 * matches nothing.
 */
export function parseInvoiceStatusQuery(raw: unknown, strict = false): string | string[] | undefined {
  const values = parseListQuery('status', raw);
  if (!values) return undefined;
  if (values.length === 1 && !strict) return values[0];
  const unknown = values.filter((value) => !invoiceStatusEnum.safeParse(value).success);
  if (unknown.length > 0) {
    throw new BadRequestException({
      code: FinanceErrors.INVALID_INVOICE_STATUS,
      message: `Unknown invoice status ${unknown.map((v) => `'${v}'`).join(', ')}; expected ${invoiceStatusEnum.options.join(', ')}`,
    });
  }
  return values.length === 1 ? values[0] : values;
}

function isIsoDate(value: string): boolean {
  const day = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !isNaN(day.getTime()) && day.toISOString().startsWith(value);
}

/**
 * Inclusive `dueFrom`/`dueTo` and `issuedFrom`/`issuedTo` of an invoice list:
 * each a YYYY-MM-DD date (400 INVALID_DATE), each `from` on or before its
 * `to` (400 INVALID_DATE_RANGE). Absent or empty bounds are left out.
 */
export function parseInvoiceDateRange(raw: Record<keyof InvoiceDateRange, unknown>): InvoiceDateRange {
  const range: InvoiceDateRange = {};
  for (const field of ['dueFrom', 'dueTo', 'issuedFrom', 'issuedTo'] as const) {
    const value = raw[field];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || !isIsoDate(value)) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_DATE,
        message: `${field} must be a date (YYYY-MM-DD); got ${JSON.stringify(value)}`,
      });
    }
    range[field] = value;
  }
  for (const [from, to] of [['dueFrom', 'dueTo'], ['issuedFrom', 'issuedTo']] as const) {
    const [start, end] = [range[from], range[to]];
    if (start && end && start > end) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_DATE_RANGE,
        message: `${from} (${start}) must be on or before ${to} (${end})`,
      });
    }
  }
  return range;
}

/** A list search: an invoice number (`INV…`) narrows by number; anything else is a student name or number. */
function listSearch(
  search: string | undefined,
  invoiceNumber: string | undefined,
): { invoiceNumber?: string; search?: string } {
  const number = numberSearch(search);
  return {
    invoiceNumber: invoiceNumber || (number?.kind === 'invoice' ? number.prefix : undefined),
    search: number ? undefined : searchTerm(search),
  };
}

/**
 * A family (Parent/Student) caller's view of an invoice: who approved the
 * agreement terms and their hash are finance-staff provenance, not theirs.
 */
function forFamily(invoice: Invoice): Invoice {
  const view: Invoice & { agreementApprovedBy?: string; agreementTermsHash?: string } = { ...invoice };
  delete view.agreementApprovedBy;
  delete view.agreementTermsHash;
  return view;
}

function familyPage<P extends { items: Invoice[] }>(page: P): P {
  return { ...page, items: page.items.map(forFamily) };
}

class BulkIssueDtoZ extends createZodDto(z.object({
  invoiceIds: z.array(z.string().min(1)).min(1),
})) {}

class BulkCancelDraftsDtoZ extends createZodDto(z.object({
  olderThanDays: z.number().int().min(0).optional(),
  academicYear: z.string().min(1).max(40).optional(),
  dryRun: z.boolean().optional(),
})) {}

/** #2361 — the run duplicate check answers 404 while `finDraftDuplicates` is off for the tenant. */
export const DraftDuplicatesFlagGuard = FinanceFlagGuard('finDraftDuplicates');

@Controller('finance/schools/:schoolId/invoices')
@UseGuards(JwtAuthGuard)
export class InvoicesController {
  private readonly logger = new Logger(InvoicesController.name);

  constructor(
    private readonly invoicesService: InvoicesService,
    private readonly identityClient: IdentityClientService,
    private readonly financeJobsService: FinanceJobsService,
    private readonly bulkInvoiceGenerateWorker: BulkInvoiceGenerateWorker,
    private readonly bulkInvoicePdfExportWorker: BulkInvoicePdfExportWorker,
    private readonly jobsDispatcher: JobsDispatcherService,
  ) {}

  /**
   * F-10.2: `@Idempotent()` so a double submit (a retried click, a network
   * replay) creates one invoice; the second call with the same key replays
   * the first response. The interceptor refuses a request without an
   * `Idempotency-Key` header (400 IDEMPOTENCY_KEY_REQUIRED), so the frontend
   * must send one first (FIN-2.12).
   */
  @Post()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  @Idempotent()
  async generate(
    @Param('schoolId') schoolId: string,
    @Body() dto: GenerateInvoiceDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Invoice> {
    const claim = (req as Request & { idempotencyClaim?: IdempotencyClaim }).idempotencyClaim;
    const context = { ...buildRequestContext(tenant, req, schoolId), ...(claim ? { idempotencyClaim: claim } : {}) };
    await this.assertCanOverrideAgreement(dto, tenant, schoolId, context);

    const request = operatorRequest(dto);
    return this.invoicesService.generate(schoolId, (await this.invoicesService.inBillingYear?.(schoolId, request, context)) ?? request, context);
  }

  /**
   * `generate()` as a dry run: the same body, the same checks, nothing
   * written. Returns the invoice's lines and totals, and `blockers` where
   * generation would refuse it. Same permissions as generation, including
   * billing:manage for `overrideAgreement`, so a preview never shows a bill
   * the caller could not create.
   */
  @Post('preview')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async preview(
    @Param('schoolId') schoolId: string,
    @Body() dto: GenerateInvoiceDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<InvoicePreviewResponse> {
    const context = buildRequestContext(tenant, req, schoolId);
    await this.assertCanOverrideAgreement(dto, tenant, schoolId, context);

    const request = operatorRequest(dto);
    return this.invoicesService.previewInvoice(schoolId, (await this.invoicesService.inBillingYear?.(schoolId, request, context)) ?? request, context);
  }

  /**
   * EPIC-FB FB-3.4 — `overrideAgreement` is a pricing bypass and needs
   * billing:manage, not the route's static billing:create. The decorator
   * can't express a per-payload permission, so the escalated check runs
   * in-handler for the flag case only (TenantAdmin bypasses RBAC, same
   * as PermissionGuard).
   */
  private async assertCanOverrideAgreement(
    dto: { overrideAgreement?: boolean },
    tenant: Pick<TenantContext, 'userId' | 'globalRole'>,
    schoolId: string,
    context: ReturnType<typeof buildRequestContext>,
  ): Promise<void> {
    if (dto.overrideAgreement !== true || tenant.globalRole === 'TenantAdmin') return;
    const check = asked(await this.identityClient.checkPermission(
      tenant.userId,
      'billing',
      'manage',
      schoolId,
      context,
    ));
    if (!check.allowed) {
      throw new ForbiddenException(
        'Permission denied: billing:manage is required for overrideAgreement',
      );
    }
  }

  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    // One status or a list (`issued,partially_paid,overdue`).
    @Query('status') statusRaw: unknown,
    @Query('studentId') studentId: string,
    @Query('academicYear') academicYear: string,
    @Query('gradeLevel') gradeLevel: string,
    // EPIC-FB FB-5.5 — 'agreement' | 'standard'; absent = today's behavior.
    @Query('billingSource') billingSourceRaw: string,
    // #348 — invoice-number lookup (prefix). Routed to GSI3, not a filter.
    @Query('invoiceNumber') invoiceNumber: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    // Student name or number, or an invoice number (`INV…`); pages through every match.
    @Query('search') search?: string,
    // Invoices priced by one agreement version chain (a filter, pages filled).
    @Query('agreementChainId') agreementChainIdRaw?: string,
    // Inclusive YYYY-MM-DD bounds on dueDate / issuedDate.
    @Query('dueFrom') dueFrom?: string,
    @Query('dueTo') dueTo?: string,
    @Query('issuedFrom') issuedFrom?: string,
    @Query('issuedTo') issuedTo?: string,
    // #1948 — only the students of this saved group (staff only; at most 500 students).
    @Query('groupId') groupIdRaw?: string,
    // late | due | owed | number: the whole filtered list in that order (staff, flag finPageReads).
    // The answer echoes `sort` only when it is ordered.
    @Query('sort') sortRaw?: string,
  ): Promise<{ items: Invoice[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean; sort?: InvoiceSort }> {
    const context = buildRequestContext(tenant, req, schoolId);
    const status = parseInvoiceStatusQuery(statusRaw);
    const dates = parseInvoiceDateRange({ dueFrom, dueTo, issuedFrom, issuedTo });
    const billingSource = (billingSourceRaw || undefined) as
      | 'agreement'
      | 'standard'
      | undefined;
    const agreementChainId = agreementChainIdRaw?.trim() || undefined;
    const sort = parseInvoiceSort(sortRaw);

    // Parent/Student callers ONLY ever see their linked students' invoices,
    // regardless of which query params they pass. The gradeLevel/GSI14
    // branch below is staff-only — it queries school-wide by grade and
    // drops studentId entirely (reverify finding: ?studentId=<own-child>
    // &gradeLevel=X previously leaked every grade-X invoice school-wide
    // to a parent who owned any one student).
    const scopedStudentId = studentId;
    const labels = await this.invoicesService.yearLabels?.(schoolId, academicYear, context);
    const year = { academicYear, ...(labels && { academicYearLabels: labels }) };
    const named = async <P extends { items: Invoice[] }>(page: P): Promise<P> =>
      ({ ...page, items: (await this.invoicesService.inCurrentYearNames?.(schoolId, page.items, context)) ?? page.items });
    const { invoiceNumber: numberPrefix, search: nameTerm } = listSearch(search, invoiceNumber);
    if (tenant.globalRole !== 'TenantAdmin') {
      const access = await this.identityClient.getFinanceAccess(schoolId, context);
      if (access === 'none') {
        throw new ForbiddenException({
          code: FinanceErrors.FINANCE_STAFF_REQUIRED,
          message: 'This needs a finance staff role at this school',
        });
      }

      if (access === 'family') {
        if (scopedStudentId) {
          await this.identityClient.enforceStudentOwnership(scopedStudentId, schoolId, context);
          return familyPage(await named(await this.invoicesService.listForStudents(schoolId, [scopedStudentId], context, {
            status, ...year, billingSource, agreementChainId, invoiceNumber: numberPrefix, gradeLevel, ...dates,
            limit: limit ? parseInt(limit, 10) : 50,
            cursor,
          })));
        }
        const linked = await this.identityClient.getLinkedStudentIds(
          tenant.userId, schoolId, context,
        );
        const linkedStudentIds = nameTerm
          ? await this.invoicesService.studentsMatchingSearch(nameTerm, linked, context)
          : linked;
        if (linkedStudentIds.length === 0) {
          return { items: [], hasMore: false };
        }
        // Query per-student via GSI2 and merge results
        return familyPage(await named(await this.invoicesService.listForStudents(schoolId, linkedStudentIds, context, {
          status, ...year, billingSource, agreementChainId, invoiceNumber: numberPrefix, gradeLevel, ...dates,
          limit: limit ? parseInt(limit, 10) : 50,
          cursor,
        })));
      }

      if (scopedStudentId) {
        await this.identityClient.enforceStudentOwnership(scopedStudentId, schoolId, context);
      }
    }

    // Isolated for the #2845 release freeze: server-side sorted invoice pagination stays
    // disabled until cursor revisioning and GSI3 consistency are hardened in a dedicated PR.
    // Callers with ?sort=... fall back cleanly to the proven unsorted list() path (matching
    // the current frontend, which sorts client-side).
    const ordered =
      process.env.FINANCE_INVOICE_SERVER_SORT_ENABLED === 'true' &&
      !!sort &&
      (await financeFlagOn('finPageReads', tenant.tenantId).catch(() => false));
    const sortedPage = async (filters: Parameters<InvoicesService['listSorted']>[2]) => {
      const page = await this.invoicesService.listSorted(schoolId, context, filters, sort!, {
        limit: limit ? parseInt(limit, 10) : 50,
        cursor,
      });
      // Too large to order: a later page has no order to resume, the first falls back to the unsorted list.
      if (page) return named(page);
      return cursor ? { items: [], hasMore: false, partial: true } : undefined;
    };

    const groupId = groupIdRaw?.trim() || undefined;
    if (groupId) {
      if (scopedStudentId) {
        throw new BadRequestException({ code: 'STUDENT_OR_GROUP', message: 'Send studentId or groupId, not both', meta: { fields: ['studentId', 'groupId'] } });
      }
      let ids = await this.groupStudentIds(schoolId, groupId, context);
      if (nameTerm && ids.length) ids = await this.invoicesService.studentsMatchingSearch(nameTerm, ids, context);
      if (ids.length === 0) return { items: [], hasMore: false };
      if (ordered) {
        const page = await sortedPage({
          studentIds: ids, status, academicYear, billingSource, agreementChainId, invoiceNumber: numberPrefix, gradeLevel, ...dates,
        });
        if (page) return page;
      }
      return named(await this.invoicesService.listForStudents(schoolId, ids, context, {
        status, ...year, billingSource, agreementChainId, invoiceNumber: numberPrefix, gradeLevel, ...dates,
        limit: limit ? parseInt(limit, 10) : 50,
        cursor,
      }));
    }

    if (ordered) {
      const page = await sortedPage({
        status, studentId: scopedStudentId, academicYear, gradeLevel, billingSource, agreementChainId,
        invoiceNumber: numberPrefix, search: nameTerm, ...dates,
      });
      if (page) return page;
    }

    // Sprint B.1 — gradeLevel filter routes to the dedicated GSI14
    // path, which is O(matching rows) rather than the school-wide
    // GSI1 scan + post-filter the default list() does. Staff-only by
    // construction (parent-scoped callers returned above). With a
    // studentId the student's own partition is the narrower read, so the
    // grade becomes a filter on it in list() instead.
    // A name search reads each matched student's own partition, where the
    // grade is a filter, so it does not route to GSI14.
    if (readsGradeIndex({ gradeLevel, studentId: scopedStudentId, search: nameTerm })) {
      return named(await this.invoicesService.listBySchoolAndGrade(schoolId, gradeLevel, context, {
        status, ...year, billingSource, agreementChainId, invoiceNumber: numberPrefix, ...dates,
        limit: limit ? parseInt(limit, 10) : 50,
        cursor,
      }));
    }

    return named(await this.invoicesService.list(schoolId, context, {
      status, studentId: scopedStudentId, ...year, billingSource, agreementChainId, invoiceNumber: numberPrefix, gradeLevel,
      search: nameTerm, ...dates,
      limit: limit ? parseInt(limit, 10) : 50,
      cursor,
    }));
  }

  /** #1948 — a saved group's students today, read from academics under the caller. */
  private async groupStudentIds(schoolId: string, groupId: string, context: RequestContext): Promise<string[]> {
    const group = await this.identityClient.getGroupStudentIds(groupId, schoolId, undefined, context);
    if (group.kind === 'not_found') {
      throw new NotFoundException({ code: FinanceErrors.FEE_GROUP_NOT_FOUND, message: 'Group not found', meta: { groupId } });
    }
    if (group.studentIds.length > STUDENT_FEE_ASSIGNMENT_GROUP_MAX) {
      throw new BadRequestException({
        code: FinanceErrors.FEE_GROUP_TOO_LARGE,
        message: `A group filter covers at most ${STUDENT_FEE_ASSIGNMENT_GROUP_MAX} students`,
        meta: { groupId, size: group.studentIds.length, max: STUDENT_FEE_ASSIGNMENT_GROUP_MAX },
      });
    }
    return group.studentIds;
  }

  // Static routes MUST be defined before dynamic :id routes in NestJS

  /**
   * #1506 — open money by due date for `from..to` (inclusive, school days, at
   * most 366 days apart): per due date the amount still due, invoices and
   * students. Served by `totals?by=dueDate`: a route of its own would add an
   * API Gateway resource node past the quota's 90% line (lint:routes).
   */
  private due(
    schoolId: string,
    from: string | undefined,
    to: string | undefined,
    tenant: TenantContext,
    req: Request,
  ): Promise<InvoicesDueResponse> {
    const { dueFrom, dueTo } = this.dueRange(from, to);
    return this.invoicesService.dueByDate(schoolId, buildRequestContext(tenant, req, schoolId), { from: dueFrom, to: dueTo });
  }

  private dueRange(from: string | undefined, to: string | undefined): { dueFrom: string; dueTo: string } {
    const { dueFrom, dueTo } = parseInvoiceDateRange({ dueFrom: from, dueTo: to, issuedFrom: undefined, issuedTo: undefined });
    if (!dueFrom || !dueTo) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_DATE_RANGE,
        message: 'from and to (YYYY-MM-DD) are both required',
      });
    }
    if (daysBetween(dueFrom, dueTo) > 366) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_DATE_RANGE,
        message: 'The range may span at most 366 days',
      });
    }
    return { dueFrom, dueTo };
  }

  /**
   * Totals of every invoice `GET …/invoices` returns for the same filters
   * (see `invoiceTotalsResponseSchema`), plus `monthBy=due|issued` for
   * `byMonth`. Finance staff only, like the school-wide list.
   */
  @Get('totals')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async totals(
    @Param('schoolId') schoolId: string,
    @Query('status') statusRaw: unknown,
    @Query('studentId') studentId: string | undefined,
    @Query('academicYear') academicYear: string | undefined,
    @Query('gradeLevel') gradeLevel: string | undefined,
    @Query('billingSource') billingSource: string | undefined,
    @Query('invoiceNumber') invoiceNumber: string | undefined,
    @Query('search') search: string | undefined,
    @Query('agreementChainId') agreementChainId: string | undefined,
    @Query('dueFrom') dueFrom: string | undefined,
    @Query('dueTo') dueTo: string | undefined,
    @Query('issuedFrom') issuedFrom: string | undefined,
    @Query('issuedTo') issuedTo: string | undefined,
    @Query('monthBy') monthBy: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    // #1506 — `by=dueDate` with `from` and `to` answers open money per due date instead.
    @Query('by') by?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    // #1503 — `by=unbilled&period=2083-08`: children with a recurring fee and no invoice for the period.
    @Query('period') period?: string,
  ): Promise<InvoiceTotalsResponse | InvoicesDueResponse | object> {
    if (by !== undefined && by !== '') {
      if (by === 'unbilled') {
        return this.invoicesService.unbilled(schoolId, buildRequestContext(tenant, req, schoolId), { period: period ?? '', academicYear: academicYear || undefined });
      }
      if (by === 'forecast') {
        const { dueFrom: forecastFrom, dueTo: forecastTo } = this.dueRange(from, to);
        return this.invoicesService.paymentForecast(schoolId, buildRequestContext(tenant, req, schoolId), { from: forecastFrom, to: forecastTo });
      }
      if (by !== 'dueDate') {
        throw new BadRequestException({ code: FinanceErrors.INVALID_DATE_RANGE, message: `Unknown by "${by}"; expected "dueDate", "unbilled" or "forecast".` });
      }
      return this.due(schoolId, from, to, tenant, req);
    }
    if (monthBy !== undefined && !invoiceTotalsMonthByEnum.safeParse(monthBy).success) {
      throw new BadRequestException(`Unknown monthBy "${monthBy}"; expected "due" or "issued".`);
    }
    const context = buildRequestContext(tenant, req, schoolId);
    return this.invoicesService.totals(schoolId, context, {
      status: parseInvoiceStatusQuery(statusRaw, true),
      studentId: studentId || undefined,
      academicYear: academicYear || undefined,
      gradeLevel: gradeLevel || undefined,
      billingSource: (billingSource || undefined) as 'agreement' | 'standard' | undefined,
      agreementChainId: agreementChainId?.trim() || undefined,
      ...listSearch(search, invoiceNumber || undefined),
      ...parseInvoiceDateRange({ dueFrom, dueTo, issuedFrom, issuedTo }),
    }, monthBy as InvoiceTotalsMonthBy | undefined);
  }

  /**
   * Bulk Ops Sprint C.6 — read-only preview backing the wizard
   * confirmation step. Resolves the studentIds[] for the same payload
   * shape as bulk-generate, then counts existing-active-invoice
   * duplicates. No DDB writes; no Idempotency-Key needed.
   *
   * Query params mirror the bulk-generate DTO discriminator:
   *   ?selectionMode=students&studentIds=a,b,c  (legacy flat shape also accepted)
   *   ?selectionMode=grades&gradeLevels=4,5     (or gradeLevels=ALL)
   *   ?feeStructureIds=fs1,fs2&billingPeriod=2026-04  (for duplicate detection)
   * A list may also be a repeated param (`?gradeLevels=4&gradeLevels=5`).
   *
   * `?detail=lines` (with `academicYear`) also prices every student through
   * the generation planner: each `students[]` row gains `status`, `lines` and
   * `total`, and the response gains `totals`. `customLineItems` (URL-encoded
   * JSON array, as in bulk-generate) and `skipZeroTotal=true` are applied
   * exactly as the run applies them. At most BULK_PREVIEW_DETAIL_LIMIT
   * students per request.
   */
  @Get('bulk-preview')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async bulkPreview(
    @Param('schoolId') schoolId: string,
    @Query('selectionMode') selectionMode: string,
    @Query('studentIds') studentIdsRaw: unknown,
    @Query('gradeLevels') gradeLevelsRaw: unknown,
    @Query('feeStructureIds') feeStructureIdsRaw: unknown,
    @Query('billingPeriod') billingPeriod: string,
    @Query('academicYear') academicYear: string,
    @Query('customLineItems') customLineItemsJson: string,
    @Query('skipZeroTotal') skipZeroTotal: string,
    @Query('detail') detail: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Query('feeAmounts') feeAmountsJson?: string,
  ): Promise<{
    studentCount: number;
    eligibleCount: number;
    duplicateCount: number;
    estimatedDurationSec: number;
    // Sprint C Phase 1 — derivable segment counters for the wizard rail.
    // Each is optional (best-effort); undefined when the underlying query
    // fails OR (for studentsNotBilledThisPeriod) when no billingPeriod was
    // supplied — see InvoicesService.computePreviewSegmentCounters.
    studentsWithBalance?: number;
    studentsNotBilledThisPeriod?: number;
    studentsNewAdmission?: number;
    // #465 — students whose agreement already priced this term. Generation
    // rejects each with 409 AGREEMENT_ACTIVE, so they are excluded from
    // eligibleCount. Counted separately from catalog duplicates because the
    // reasons differ; a student who is both is counted once for eligibility.
    agreementBlockedCount?: number;
    // EPIC-FB FB-3.7 — per-student agreement coverage of the requested
    // feeTypes ('agreement' = all covered, 'mixed' = some, 'standard' =
    // none / no agreement). Optional + best-effort: absent when
    // BILLING_AGREEMENTS_ENABLED='false' or resolution failed.
    //
    // #465 — each row also carries what the agreement replaces and for how
    // much, so the caller totals a batch as
    //   catalog(requested structures NOT in suppressedFeeStructureIds)
    //     + agreementAmount
    // instead of pricing agreement-covered students at catalog rates.
    // With detail=lines each row also carries status, lines and total.
    students?: Array<PreviewBillingSource | BulkPreviewStudentDetail>;
    // #477 — students no requested fee structure applies to.
    noApplicableFeesCount?: number;
    // Each student counted in duplicateCount, with the invoice that already
    // bills them for this period and its status. Same check, so length === duplicateCount.
    duplicates?: BulkPreviewDuplicate[];
    // detail=lines only.
    totals?: BulkPreviewTotals;
  }> {
    if (detail && detail !== 'lines') {
      throw new BadRequestException(`Unknown detail "${detail}"; the only value is "lines".`);
    }
    const context = buildRequestContext(tenant, req, schoolId);
    const request = {
      selectionMode: selectionMode as 'students' | 'grades' | undefined,
      studentIds: parseListQuery('studentIds', studentIdsRaw),
      gradeLevels: parseListQuery('gradeLevels', gradeLevelsRaw),
      feeStructureIds: parseListQuery('feeStructureIds', feeStructureIdsRaw) ?? [],
      billingPeriod: billingPeriod || undefined,
      academicYear: academicYear || undefined,
      customLineItems: parseCustomLineItemsQuery(customLineItemsJson),
      skipZeroTotal: skipZeroTotal === 'true',
      detail: detail === 'lines' ? 'lines' as const : undefined,
      feeAmounts: parseFeeAmountsQuery(feeAmountsJson),
    };
    return this.invoicesService.bulkPreview(schoolId, (await this.invoicesService.inBillingYear?.(schoolId, request, context)) ?? request, context);
  }

  /**
   * Sprint E.3 — bulk-generate with auto-async promotion.
   *
   * The route accepts the same `BulkGenerateInvoiceDto` shape as before.
   * Routing is:
   *
   *   1. Resolve the studentIds[] (via the same C.3 resolver).
   *   2. If `studentCount > SYNC_LIMIT (25)` OR the caller passed
   *      `?async=true`, route to the ASYNC path:
   *        - Create a FinanceJob row (status='queued').
   *        - Schedule the worker via `setImmediate` (background).
   *        - Return 202 + `{ jobId }` synchronously.
   *      The HTTP request returns immediately; the operator polls
   *      `GET /finance/jobs/:jobId` for progress.
   *   3. Otherwise (≤25 students, no `async=true`), execute the
   *      existing synchronous `generateBulk` path (unchanged shape).
   *
   * Idempotency: the route is `@Idempotent()`-decorated so a duplicate
   * submission with the same `Idempotency-Key` HTTP header replays the
   * original response (the 202 + jobId for async, or the sync result).
   * The interceptor stores the response body so the operator sees a
   * consistent jobId across retries.
   *
   * Pre-E.3 behavior: anything over 25 threw 413. Post-E.3: 25-boundary
   * studentCount silently promotes to async (returns 202 instead). The
   * existing 413 test in invoices.controller.bulkGenerate.spec.ts is
   * updated to assert the new 202 + jobId shape.
   */
  @Post('bulk-generate')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  @Idempotent()
  async bulkGenerate(
    @Param('schoolId') schoolId: string,
    @Body() dto: BulkGenerateInvoiceDtoZ,
    @Query('async') asyncFlag: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<
    | BulkGenerateSyncResult
    | { jobId: string; status: 'queued'; requested: number }
  > {
    const context = buildRequestContext(tenant, req, schoolId);

    // Before resolving students: an ad-hoc line naming a previous balance is
    // refused outright. See `InvoicesService.assertAdHocLinesBillable`.
    this.invoicesService.assertAdHocLinesBillable(dto.customLineItems);
    dto = (await this.invoicesService.inBillingYear?.(schoolId, dto, context)) ?? dto;

    // PR #341 review F6: threshold is now env-tunable via
    // BULK_SYNC_THRESHOLD (default 25) so operators can adjust the
    // sync/async cutoff without an ECS roll.
    const SYNC_LIMIT = parseSyncThreshold();

    // Resolve studentIds first — gives us the exact count for the sync/
    // async fork AND the `requested` value on the job row.
    const resolvedStudentIds = await this.invoicesService.resolveStudentIdsForBulkGenerate(
      schoolId,
      dto,
      context,
    );

    const forceAsync = asyncFlag === 'true';
    const shouldRunAsync = forceAsync || resolvedStudentIds.length > SYNC_LIMIT;

    if (!shouldRunAsync) {
      // Sync path — unchanged.
      return this.invoicesService.generateBulk(schoolId, dto, context);
    }

    // Async path — the request-level refusals the sync path makes, before a
    // job is queued, then create the job, schedule the worker, return 202.
    await this.invoicesService.assertBulkRequestBillable(schoolId, dto, context);
    const idempotencyKey = (req.headers['idempotency-key'] || req.headers['Idempotency-Key']) as
      | string
      | undefined;
    const job = await this.financeJobsService.create(
      {
        schoolId,
        operatorId: context.userId,
        jobType: 'bulk_invoice_generate',
        requested: resolvedStudentIds.length,
        idempotencyKey,
      },
      context,
    );

    // Kick off worker on the next event-loop tick. PR #341 review F6:
    // `setImmediate` yields to the libuv I/O cycle so the 202 response
    // is fully flushed to the client BEFORE the worker begins its
    // 1000+ DDB/HTTP operations. The prior `Promise.resolve().then(...)`
    // ran in the microtask queue ahead of I/O, breaking that ordering
    // contract on the Sprint E.3 spec line 441.
    //
    // setImmediate returns a timer handle (not a Promise), so the
    // worker's error handling must be attached explicitly via .catch.
    // The worker's outer try/catch + markFailed is the primary
    // safety net; this catch is defense-in-depth for the truly-
    // unexpected (e.g. lock acquisition itself threw).
    // Cost-redesign C3.7 — inline (this process, after the 202 flushes) or
    // SQS (the finance worker function), per JOBS_TRANSPORT.
    const workerInput = { ...dto, schoolId, resolvedStudentIds };
    await this.jobsDispatcher.dispatch(
      {
        jobId: job.jobId,
        jobType: 'bulk_invoice_generate',
        schoolId,
        input: workerInput as unknown as Record<string, unknown>,
        run: () => this.bulkInvoiceGenerateWorker.run(job.jobId, workerInput, context),
      },
      context,
    );

    res.status(HttpStatus.ACCEPTED);
    return { jobId: job.jobId, status: 'queued', requested: resolvedStudentIds.length };
  }

  /**
   * Sprint F.4 — bulk PDF export.
   *
   * `POST /finance/schools/:schoolId/invoices/bulk-pdf-export`
   *
   * Operator selects N invoices via the list filter + multi-select on
   * the frontend (Sprint F.5). Controller atomically creates a
   * `FinanceJob` row + the MVP.5 active-export sentinel (single
   * concurrent export per school), dispatches the F.3
   * `BulkInvoicePdfExportWorker` via `setImmediate`, and returns 202
   * with `jobId`. Frontend (F.5) polls `GET /finance/jobs/:jobId`.
   *
   * Error envelope (operator-facing):
   *   409 ACTIVE_EXPORT_ALREADY_RUNNING — sentinel collision (MVP.5).
   *     Body carries `runningJobId` so the frontend can deep-link.
   *   413 PAYLOAD_TOO_LARGE — invoiceIds.length > BULK_EXPORT_CAPS.zip.
   *   501 NOT_IMPLEMENTED — `format='merged_pdf'` (deferred to H.3).
   *
   * Idempotency: the route is `@Idempotent()`-decorated, so the
   * existing Sprint 0.2 interceptor handles double-submit. A second
   * POST with the same `Idempotency-Key` returns the original 202
   * body verbatim — operator sees the same jobId.
   *
   * Worker contract (per F.3): the worker is detached via
   * `setImmediate`. Its outer try/catch + markFailed handles its own
   * failure modes; the `.catch()` here is defense-in-depth for the
   * truly-unexpected (e.g. lock acquisition itself threw).
   *
   * Three-way route registration (CLAUDE.md §434-460):
   *   1. This controller method (Nest)
   *   2. `tenant-api-prod.json` (API GW) — REQUIRED, see F.4 PR
   *   3. `nginx.template` — no change needed; `^/finance` covers
   */
  @Post('bulk-pdf-export')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  @Idempotent()
  async bulkPdfExport(
    @Param('schoolId') schoolId: string,
    @Body(new ZodValidationPipe(bulkPdfExportSchema)) dto: BulkPdfExportDto,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ jobId: string; message: string }> {
    // Sprint H.3 — merged_pdf is now supported (was 501 in F.4). Per-format
    // caps: 2000 for zip (streams via archiver, bounded by process memory
    // via multipart upload buffer), 1000 for merged_pdf (pdf-lib holds the
    // full output in memory before upload).
    const cap = BULK_EXPORT_CAPS[dto.format];
    if (dto.invoiceIds.length > cap) {
      throw new PayloadTooLargeException({
        code: 'PAYLOAD_TOO_LARGE',
        message: `invoiceIds count ${dto.invoiceIds.length} exceeds the ${cap} cap for ${dto.format} exports.`,
        limit: cap,
        requested: dto.invoiceIds.length,
      });
    }

    const context = buildRequestContext(tenant, req, schoolId);

    // MVP.5 atomic create + active-export sentinel. If a second
    // submission for the same school arrives while the first is still
    // running, the sentinel's `attribute_not_exists` ConditionExpression
    // fails the entire transaction → ActiveExportAlreadyRunningError →
    // 409 with `runningJobId`. The first job's state is untouched.
    const idempotencyKey = (req.headers['idempotency-key'] || req.headers['Idempotency-Key']) as
      | string
      | undefined;
    let job;
    try {
      job = await this.financeJobsService.create(
        {
          schoolId,
          operatorId: context.userId,
          jobType: 'bulk_invoice_pdf_export',
          requested: dto.invoiceIds.length,
          outputFormat: dto.format,
          idempotencyKey,
        },
        context,
        {
          singleActiveExportGuard: {
            schoolId,
            jobType: 'bulk_invoice_pdf_export',
          },
        },
      );
    } catch (err) {
      if (err instanceof ActiveExportAlreadyRunningError) {
        throw new ConflictException({
          code: 'ACTIVE_EXPORT_ALREADY_RUNNING',
          message:
            `A bulk export is already running for school ${err.schoolId}. ` +
            `Wait for it to finish or check job ${err.runningJobId}.`,
          runningJobId: err.runningJobId,
          schoolId: err.schoolId,
          jobType: err.jobType,
        });
      }
      throw err;
    }

    // Dispatch worker on the next event-loop tick. Same pattern as
    // E.3 bulk-generate — `setImmediate` yields to libuv I/O so the
    // 202 response is fully flushed BEFORE the worker starts its
    // multi-minute pipeline.
    // Cost-redesign C3.7 — inline (this process, after the 202 flushes) or
    // SQS (the finance worker function), per JOBS_TRANSPORT.
    const workerInput = { schoolId, invoiceIds: dto.invoiceIds, format: dto.format };
    await this.jobsDispatcher.dispatch(
      {
        jobId: job.jobId,
        jobType: 'bulk_invoice_pdf_export',
        schoolId,
        input: workerInput as unknown as Record<string, unknown>,
        run: () => this.bulkInvoicePdfExportWorker.run(job.jobId, workerInput, context),
      },
      context,
    );

    res.status(HttpStatus.ACCEPTED);
    return {
      jobId: job.jobId,
      // Sprint §5d MVP.6 — operator copy backend-injected so a single
      // source-of-truth exists. F.5 frontend renders verbatim.
      message: 'Large exports run in the background and may take a few minutes.',
    };
  }

  /**
   * #2361 — the drafts of one run (grade + billing period) that would charge
   * a fee twice if issued. Same permission as bulk-issue; behind
   * `finDraftDuplicates`, off by default.
   */
  @Get('draft-duplicates')
  @UseGuards(DraftDuplicatesFlagGuard, PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async draftDuplicates(
    @Param('schoolId') schoolId: string,
    @Query('gradeLevel') gradeLevel: string,
    @Query('billingPeriod') billingPeriod: string,
    @Query('academicYear') academicYear: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<DraftDuplicatesResponse> {
    if (typeof gradeLevel !== 'string' || !gradeLevel.trim()) {
      throw new BadRequestException({ code: FinanceErrors.GRADE_LEVEL_REQUIRED, message: 'gradeLevel is required' });
    }
    if (typeof billingPeriod !== 'string' || !billingPeriod.trim()) {
      throw new BadRequestException({ code: FinanceErrors.BILLING_PERIOD_REQUIRED, message: 'billingPeriod is required' });
    }
    const context = buildRequestContext(tenant, req, schoolId);
    return this.invoicesService.draftDuplicates(
      schoolId,
      {
        gradeLevel: gradeLevel.trim(),
        billingPeriod: billingPeriod.trim(),
        ...(typeof academicYear === 'string' && academicYear.trim() ? { academicYear: academicYear.trim() } : {}),
      },
      context,
    );
  }

  @Post('bulk-issue')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async bulkIssue(
    @Param('schoolId') schoolId: string,
    @Body() dto: BulkIssueDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ issued: number; failed: number; errors: string[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.invoicesService.bulkIssue(schoolId, dto.invoiceIds, context);
  }

  /**
   * EPIC-FB FB-0.3(a) — bulk-cancel stale draft invoices.
   *
   * `dryRun` defaults to TRUE — the destructive path requires an explicit
   * `dryRun: false`. Permission mirrors the sibling bulk mutation
   * (`bulk-issue` → `billing:edit`).
   *
   * API GW registration (`tenant-api-prod.json`) lands in the follow-up
   * routes package; nginx needs nothing (existing `/finance` prefix block).
   */
  @Post('bulk-cancel-drafts')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async bulkCancelDrafts(
    @Param('schoolId') schoolId: string,
    @Body() dto: BulkCancelDraftsDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ matched: number; cancelled: number; dryRun: boolean; sample: string[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.invoicesService.bulkCancelDrafts(
      schoolId,
      {
        olderThanDays: dto?.olderThanDays,
        academicYear: dto?.academicYear,
        dryRun: dto?.dryRun !== false,
      },
      context,
    );
  }

  @Get('export')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async exportCsv(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res() res: Response,
    // #1948 — only a saved group's students (at most 500), resolved before any byte is sent.
    @Query('groupId') groupIdRaw?: string,
  ): Promise<void> {
    const context = buildRequestContext(tenant, req, schoolId);
    const groupId = groupIdRaw?.trim() || undefined;
    const only = groupId ? new Set(await this.groupStudentIds(schoolId, groupId, context)) : undefined;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="invoices.csv"');

    const stream = Readable.from(this.invoicesService.streamInvoicesCsvRows(schoolId, context, only));
    stream.pipe(res);
  }

  // Dynamic :id routes below

  @Get(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async get(
    @Param('schoolId') schoolId: string,
    @Param('id') invoiceId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Invoice> {
    const context = buildRequestContext(tenant, req, schoolId);
    const stored = await this.invoicesService.get(schoolId, invoiceId, context);
    const invoice = (await this.invoicesService.inCurrentYearNames?.(schoolId, [stored], context))?.[0] ?? stored;

    // Entity-level ownership enforcement
    await this.identityClient.enforceStudentOwnership(invoice.studentId, schoolId, context);

    // Approver and terms hash are finance-staff provenance: anyone else gets the family view.
    if (tenant.globalRole !== 'TenantAdmin' && (await this.identityClient.getFinanceAccess(schoolId, context)) !== 'staff') {
      return forFamily(invoice);
    }
    return invoice;
  }

  @Patch(':id')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async update(
    @Param('schoolId') schoolId: string,
    @Param('id') invoiceId: string,
    @Body() dto: UpdateInvoiceDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Invoice> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.invoicesService.update(schoolId, invoiceId, dto, context);
  }

  @Post(':id/issue')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async issue(
    @Param('schoolId') schoolId: string,
    @Param('id') invoiceId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Body() body?: { overrideAgreement?: unknown; overrideReason?: unknown },
  ): Promise<Invoice> {
    const context = buildRequestContext(tenant, req, schoolId);
    // FIN-AG.7 — the bypass for a draft an active agreement now covers.
    const opts = {
      overrideAgreement: body?.overrideAgreement === true,
      overrideReason: typeof body?.overrideReason === 'string' ? body.overrideReason.slice(0, 500) : undefined,
    };
    await this.assertCanOverrideAgreement(opts, tenant, schoolId, context);
    return this.invoicesService.issue(schoolId, invoiceId, context, opts);
  }

  /**
   * FIN-5.6 — lower an issued charge (D-3 "price reduced"). `billing:manage`,
   * as for refunds: it changes what a family owes. 404
   * CHARGE_ADJUSTMENTS_DISABLED while FINANCE_CHARGE_ADJUSTMENTS_ENABLED is off.
   */
  @Post(':id/adjustments')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async adjustCharge(
    @Param('schoolId') schoolId: string,
    @Param('id') invoiceId: string,
    @Body() dto: CreateChargeAdjustmentDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Invoice> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.invoicesService.adjustCharge(schoolId, invoiceId, dto, context);
  }

  /**
   * Render the invoice as a PDF. Sprint C.1.5 — the **first user-visible
   * PDF in prod**.
   *
   * Permission: reuses `billing:view` (no new key per the master plan).
   * Ownership: enforced via `enforceStudentOwnership` before render —
   * Students + Parents accessing their own invoices is fine; cross-student
   * leakage is blocked.
   *
   * Response: binary `application/pdf` blob with `Content-Disposition:
   * inline` (browsers render in-tab) and a filename built from the
   * invoiceNumber (operator-friendly when saved-as).
   *
   * Streaming vs buffer: V1 buffers — invoices are small (~5-20kB) and the
   * Buffer return shape is simpler. Future PR can stream if multi-page
   * invoices push past 500kB.
   */
  /**
   * EPIC-FB FB-5.4 — invoice provenance ("why") trace.
   *
   * `GET /finance/schools/:schoolId/invoices/:id/provenance`
   *
   * Permission: `billing:view` + the same entity-level ownership check as
   * `GET :id` — the trace exposes nothing the invoice detail's own line
   * items don't already show (agreement title appears in the line
   * description; negotiated amounts are the line amounts), plus resolved
   * referent names.
   *
   * The response carries an `overrides[]` array (BH-1.2/1.3) when the
   * operator bypassed an active agreement (`overrideAgreement: true`) on this
   * invoice — reconstructed from the queryable `finance.agreement.bypassed`
   * audit rows. Omitted when there are none or the audit query is
   * unavailable (best-effort; see the service JSDoc).
   *
   * Three-way route registration (CLAUDE.md): Nest (here) +
   * `tenant-api-prod.json` (orchestrator handles the API GW row after this
   * package); nginx needs nothing (existing `/finance` prefix block).
   */
  @Get(':id/provenance')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getProvenance(
    @Param('schoolId') schoolId: string,
    @Param('id') invoiceId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<InvoiceProvenanceDto> {
    const context = buildRequestContext(tenant, req, schoolId);

    // Ownership check BEFORE the trace composition — mirror of `get(:id)`.
    const invoice = await this.invoicesService.get(schoolId, invoiceId, context);
    await this.identityClient.enforceStudentOwnership(invoice.studentId, schoolId, context);

    return this.invoicesService.getProvenance(schoolId, invoiceId, context);
  }

  @Get(':id/pdf')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getPdf(
    @Param('schoolId') schoolId: string,
    @Param('id') invoiceId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const context = buildRequestContext(tenant, req, schoolId);

    // Ownership check BEFORE the render to avoid wasting render budget on a
    // 403-bound request. Mirror the existing pattern in `get(:id)` at
    // line ~149.
    const invoice = await this.invoicesService.get(schoolId, invoiceId, context);
    await this.identityClient.enforceStudentOwnership(invoice.studentId, schoolId, context);

    const buffer = await this.invoicesService.getPdf(schoolId, invoiceId, context);

    // `inline` so browsers render in-tab; the explicit filename gives a
    // sensible name if the user clicks "Save as". `Cache-Control: private,
    // no-store` keeps presigned-URL-bearing PDFs out of shared caches
    // (logo URL inside the PDF embed has a 10-min TTL — fine for this
    // single delivery, but we don't want intermediaries caching the bytes).
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${invoice.invoiceNumber}.pdf"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, no-store',
    });
    res.send(buffer);
  }
}

/**
 * `enrollmentId` marks an invoice the enrollment webhook raised, which skips
 * pro-rating and the enrollment-type check because the webhook already
 * applied them. An operator request may not claim that.
 */
function operatorRequest<T extends { enrollmentId?: string }>(dto: T): T {
  return { ...dto, enrollmentId: undefined, academicYearId: undefined };
}
