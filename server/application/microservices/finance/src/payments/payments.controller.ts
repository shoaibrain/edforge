import {
  Controller,
  Get, Post,
  Body, Param, Query, Res,
  UseGuards, Req,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  PayloadTooLargeException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Readable } from 'stream';
import { PaymentsService, type PaymentListPage } from './payments.service';
import { PaymentsSummaryService } from './payments-summary.service';
import { FamilyBillingService } from '../family-billing/family-billing.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FamilyPayerGuard } from './family-payer.guard';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import type { PaymentTargetKind } from './payments.service';
import { RecordManualPaymentDtoZ, InitiatePaymentDtoZ, InitiateMultiPaymentDtoZ, VoidPaymentDtoZ, CreateRefundDtoZ, SetChequeClearanceDtoZ } from '../common/dto/zod-dtos';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import { ZodValidationPipe } from 'nestjs-zod';
import { Idempotent } from '../common/interceptors/idempotent.interceptor';
import { FinanceJobsService } from '../bulk-ops/finance-jobs.service';
import { BulkReceiptPdfExportWorker } from '../bulk-ops/workers/bulk-receipt-pdf-export.worker';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { ActiveExportAlreadyRunningError } from '../bulk-ops/active-export-already-running.error';
import { BULK_EXPORT_CAPS } from '../bulk-ops/bulk-export-caps';
import {
  bulkReceiptPdfExportSchema,
  type BulkReceiptPdfExportDto,
} from '@aibrains/shared-types';
import { DrawerClosesService } from './drawer-closes.service';
import { DaySheetPdfService } from './day-sheet-pdf.service';
import type { DrawerClose, Payment, PaymentsSummary, Receipt, InitiatePaymentResponse, InitiateMultiPaymentResponse, VerifyPaymentResponse } from '@aibrains/shared-types';

function parseTargetKind(raw: string | undefined): PaymentTargetKind | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw !== 'invoice' && raw !== 'previous_balance') {
    throw new BadRequestException({
      code: FinanceErrors.INVALID_TARGET_KIND,
      message: `targetKind must be "invoice" or "previous_balance"; got ${JSON.stringify(raw)}`,
    });
  }
  return raw;
}

@Controller('finance')
@UseGuards(JwtAuthGuard)
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly identityClient: IdentityClientService,
    // Sprint G.3 — bulk receipt PDF export deps. Same trio as the F.4
    // invoice endpoint (financeJobsService for the atomic job+sentinel
    // create; BulkReceiptPdfExportWorker for the setImmediate dispatch).
    // Injected here rather than in a separate bulk-ops controller so
    // the receipt export lives next to the single-receipt endpoint,
    // matching the invoice-side layout at invoices.controller.ts.
    private readonly financeJobsService: FinanceJobsService,
    private readonly bulkReceiptPdfExportWorker: BulkReceiptPdfExportWorker,

    private readonly jobsDispatcher: JobsDispatcherService,
    private readonly paymentsSummaryService: PaymentsSummaryService,
    private readonly familyBillingService: FamilyBillingService,
    private readonly drawerCloses: DrawerClosesService,
    private readonly daySheetPdf: DaySheetPdfService,
  ) {}

  // =========================================================================
  // MANUAL PAYMENT (cash, bank_transfer, cheque)
  // =========================================================================

  @Post('schools/:schoolId/payments/manual')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async recordManualPayment(
    @Param('schoolId') schoolId: string,
    @Body() dto: RecordManualPaymentDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Payment> {
    // Without a key a resend cannot be told from a second payment of the same amount.
    if (!dto.idempotencyKey) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'idempotencyKey is required, so that a payment sent twice is recorded once.',
      });
    }
    const context = buildRequestContext(tenant, req, schoolId);

    return this.paymentsService.recordManualPayment(schoolId, dto, context);
  }

  // =========================================================================
  // GATEWAY PAYMENT INITIATION & VERIFICATION
  // =========================================================================

  @Post('schools/:schoolId/payments/initiate')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
  async initiatePayment(
    @Param('schoolId') schoolId: string,
    @Body() dto: InitiatePaymentDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<InitiatePaymentResponse> {
    const context = buildRequestContext(tenant, req, schoolId);

    // Enforce student ownership: parents can only pay their own children's invoices
    if (tenant.globalRole !== 'TenantAdmin') {
      const invoice = await this.paymentsService.getInvoiceForOwnershipCheck(
        schoolId, dto.invoiceId, context,
      );
      await this.identityClient.enforceStudentOwnership(invoice.studentId, schoolId, context);
    }

    return this.paymentsService.initiatePayment(schoolId, dto, context);
  }

  /**
   * #2366 — one gateway payment for several bills (a parent's children at
   * this school). Behind `finMultiBillPay`; a retry with the same
   * Idempotency-Key replays the first answer. Every bill's student must be
   * the caller's, checked before anything is read for payment.
   */
  @Post('schools/:schoolId/payments/initiate-multi')
  @Idempotent()
  @UseGuards(FinanceFlagGuard('finMultiBillPay'), FamilyPayerGuard)
  async initiateMultiPayment(
    @Param('schoolId') schoolId: string,
    @Body() dto: InitiateMultiPaymentDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<InitiateMultiPaymentResponse> {
    const context = buildRequestContext(tenant, req, schoolId);

    if (tenant.globalRole !== 'TenantAdmin') {
      const owners = await Promise.all(
        dto.applications.map((a) => this.paymentsService.getInvoiceForOwnershipCheck(schoolId, a.invoiceId, context)),
      );
      // Own children only, by guardian link. Not enforceStudentOwnership,
      // which lets finance staff through for every family.
      const children = await this.identityClient.getLinkedStudentIds(context.userId, schoolId, context);
      if (!owners.every((o) => children.includes(o.studentId))) {
        throw new ForbiddenException('Access denied to this resource');
      }
    }

    return this.paymentsService.initiateMultiPayment(schoolId, dto, context);
  }

  @Get('payments/verify/:sessionId')
  async verifyPayment(
    @Param('sessionId') sessionId: string,
    @Query() callbackData: Record<string, string>,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<VerifyPaymentResponse> {
    const context = buildRequestContext(tenant, req);

    // Ownership check: resolve schoolId + studentId from session, then enforce
    const sessionCtx = await this.paymentsService.resolveSessionContext(sessionId, context);
    const paid = sessionCtx.studentIds ?? [sessionCtx.studentId];
    // A guardian who can start a payment can finish it, whatever their role (#2366).
    const children = await this.identityClient.getLinkedStudentIds(context.userId, sessionCtx.schoolId, context);
    if (!paid.every((studentId) => children.includes(studentId))) {
      for (const studentId of paid) {
        await this.identityClient.enforceStudentOwnership(studentId, sessionCtx.schoolId, context);
      }
    }

    return this.paymentsService.verifyPayment(sessionId, callbackData, context);
  }

  // =========================================================================
  // LIST PAYMENTS
  // =========================================================================

  @Get('schools/:schoolId/payments')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async listSchoolPayments(
    @Param('schoolId') schoolId: string,
    @Query('status') status: string,
    @Query('gateway') gateway: string,
    @Query('gradeLevel') gradeLevel: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    // Receipt number (`RCP…`), invoice number (`INV…`), or a student name or number.
    @Query('search') search?: string,
    // The payments of one student, or of every member of a family; one of these or `search`.
    @Query('studentId') studentId?: string,
    @Query('familyId') familyId?: string,
    // #894 — only payments that paid an invoice, or only ones that paid a previous balance.
    @Query('targetKind') targetKindRaw?: string,
  ): Promise<PaymentListPage> {
    const context = buildRequestContext(tenant, req, schoolId);
    const targetKind = parseTargetKind(targetKindRaw);

    const scopes = [studentId, familyId, search].filter((v) => typeof v === 'string' && v.trim() !== '');
    if ((studentId?.trim() || familyId?.trim()) && scopes.length > 1) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_FILTER_CONFLICT,
        message: 'Give at most one of studentId, familyId and search.',
      });
    }
    if (studentId?.trim() || familyId?.trim()) {
      const studentIds = studentId?.trim()
        ? [studentId.trim()]
        : (await this.familyBillingService.resolveFamilyMembersOrThrow(schoolId, familyId!.trim(), context))
          .members.map((m) => m.studentId);
      return this.paymentsService.listByStudents(schoolId, studentIds, context, {
        status, gateway, targetKind,
        gradeLevel: gradeLevel?.trim() ? gradeLevel : undefined,
        limit: limit ? parseInt(limit, 10) : undefined,
        cursor,
      });
    }

    // Sprint B.2 — gradeLevel filter routes to GSI14. Mirror of
    // invoices.controller#list. Sparse on the index — payments without
    // a snapshot gradeLevel never appear here (operator UI gates the
    // "Unknown" bucket via a separate path, post-Sprint-B fast-follow).
    if (gradeLevel && gradeLevel.trim()) {
      return this.paymentsService.listBySchoolAndGrade(schoolId, gradeLevel, context, {
        status, gateway, search, targetKind,
        limit: limit ? parseInt(limit, 10) : 50,
        cursor,
      });
    }

    return this.paymentsService.listBySchool(schoolId, context, {
      status, gateway, search, targetKind,
      limit: limit ? parseInt(limit, 10) : 50,
      cursor,
    });
  }

  /** FIN-8.8: the payments page tiles, from every payment row (FIN-8.7). */
  @Get('schools/:schoolId/payments/summary')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getPaymentsSummary(
    @Param('schoolId') schoolId: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('view') view: string | undefined,
    @Query('day') day: string | undefined,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<PaymentsSummary | { items: DrawerClose[] }> {
    const context = buildRequestContext(tenant, req, schoolId);
    if (view === 'drawer') {
      if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new BadRequestException({ code: FinanceErrors.INVALID_DATE_RANGE, message: 'day (YYYY-MM-DD) is required' });
      }
      return this.drawerCloses.list(schoolId, day, context);
    }
    return this.paymentsSummaryService.getSummary(schoolId, context, {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
  }

  /** The day's money as a page to sign when the drawer is counted. */
  @Get('schools/:schoolId/payments/day-sheet')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getDaySheetPdf(
    @Param('schoolId') schoolId: string,
    @Query('day') day: string | undefined,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_DATE_RANGE, message: 'day (YYYY-MM-DD) is required' });
    }
    const buffer = await this.daySheetPdf.render(schoolId, day, buildRequestContext(tenant, req, schoolId));
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="day-sheet-${day}.pdf"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, no-store',
    });
    res.send(buffer);
  }

  @Get('schools/:schoolId/payments/export')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async exportPaymentsCsv(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const context = buildRequestContext(tenant, req, schoolId);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="payments.csv"');

    const stream = Readable.from(this.paymentsService.streamPaymentsCsvRows(schoolId, context));
    stream.pipe(res);
  }

  @Get('schools/:schoolId/invoices/:invoiceId/payments')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async listInvoicePayments(
    @Param('schoolId') schoolId: string,
    @Param('invoiceId') invoiceId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Payment[]> {
    const context = buildRequestContext(tenant, req, schoolId);

    // A family caller sees the payments of their own child's invoice only;
    // multi-target family rows are then REDACTED unless they own ALL target
    // students (service-side). Users with neither a staff nor a family role
    // see nothing.
    const access = await this.identityClient.getFinanceAccess(schoolId, context);
    if (access === 'none') {
      throw new ForbiddenException({
        code: FinanceErrors.FINANCE_STAFF_REQUIRED,
        message: 'This needs a finance staff role at this school',
      });
    }
    const parentScoped = access === 'family';
    if (parentScoped) {
      const invoice = await this.paymentsService.getInvoiceForOwnershipCheck(schoolId, invoiceId, context);
      await this.identityClient.enforceStudentOwnership(invoice.studentId, schoolId, context);
    }

    return this.paymentsService.listByInvoice(schoolId, invoiceId, context, { parentScoped });
  }

  // =========================================================================
  // GET PAYMENT & RECEIPT
  // =========================================================================

  @Get('payments/:paymentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getPayment(
    @Param('paymentId') paymentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Payment> {
    const context = buildRequestContext(tenant, req, schoolId);
    const { payment, ownershipStudentIds } =
      await this.paymentsService.getWithOwnershipTargets(schoolId, paymentId, context);

    // Entity-level ownership enforcement — round-3 B1 (same owner decision
    // as review F3 on receipts): multi-target family payments enforce
    // ownership of ALL target students; a single-target row with a missing
    // studentId yields a '' target no caller owns, so parent-scoped
    // callers get 403 instead of the pre-fix falsy-skip that exposed
    // applications[]/familyId/receiptNumber to any parent. Staff bypass
    // lives in the identity client and is unchanged. (The pre-fix check
    // also compared the billing-account id against LINKED STUDENT ids —
    // wrong id-space; the service now returns real studentIds.)
    for (const studentId of ownershipStudentIds) {
      await this.identityClient.enforceStudentOwnership(studentId, schoolId, context);
    }

    return payment;
  }

  @Get('payments/:paymentId/receipt')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getReceipt(
    @Param('paymentId') paymentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Receipt> {
    const context = buildRequestContext(tenant, req, schoolId);
    const { receipt, ownershipStudentIds } =
      await this.paymentsService.getReceiptWithOwnershipTargets(schoolId, paymentId, context);

    // Entity-level ownership enforcement. Review F3 (owner decision
    // 2026-07-05): a multi-target family receipt requires ownership of ALL
    // target students — one owned sibling must not expose the others'
    // billing. Single-target payments carry exactly one id (unchanged).
    for (const studentId of ownershipStudentIds) {
      if (studentId) {
        await this.identityClient.enforceStudentOwnership(studentId, schoolId, context);
      }
    }

    return receipt;
  }

  /**
   * Render the payment receipt as a PDF. Sprint C.1.6 — second
   * user-visible PDF endpoint (mirror of C.1.5 invoice PDF).
   *
   * Permission: reuses `billing:view` (no new key).
   * Ownership: enforced before render via `enforceStudentOwnership`
   * using the JSON receipt's studentId (Payment carries studentId
   * directly; we fetch the receipt JSON first which also validates the
   * payment exists + is completed).
   *
   * Response: binary `application/pdf` blob with `Content-Disposition:
   * inline` and a filename built from the receiptNumber (e.g.
   * `RCP-12345678.pdf`).
   */
  @Get('payments/:paymentId/receipt/pdf')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getReceiptPdf(
    @Param('paymentId') paymentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const context = buildRequestContext(tenant, req, schoolId);

    // Ownership check BEFORE the render — mirror of the getReceipt JSON
    // endpoint above. The receipt fetch also validates payment exists +
    // is completed; service.getReceiptPdf will load entities again
    // separately. Slight redundancy accepted for V1 — both calls hit DDB
    // on the same partition (cheap). Review F3 (owner decision
    // 2026-07-05): multi-target receipts enforce ownership of ALL target
    // students, not just the first.
    const { receipt, ownershipStudentIds } =
      await this.paymentsService.getReceiptWithOwnershipTargets(schoolId, paymentId, context);
    for (const studentId of ownershipStudentIds) {
      if (studentId) {
        await this.identityClient.enforceStudentOwnership(studentId, schoolId, context);
      }
    }

    const buffer = await this.paymentsService.getReceiptPdf(schoolId, paymentId, context);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${receipt.receiptNumber}.pdf"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, no-store',
    });
    res.send(buffer);
  }

  /**
   * Sprint G.3 — bulk RECEIPT PDF export (mirror of F.4 invoice endpoint).
   *
   * `POST /finance/schools/:schoolId/payments/bulk-pdf-export`
   *
   * Operator selects N payments via row-select on the payment list
   * (Sprint G.1 frontend) → hits Download PDF (ZIP) → this endpoint
   * atomically creates a FinanceJob row + MVP.5 active-export sentinel,
   * dispatches the BulkReceiptPdfExportWorker (G.2) via setImmediate,
   * and returns 202 with jobId. Frontend polls
   * GET /finance/jobs/:jobId at 2s cadence via the same drawer +
   * useFinanceJob hook already used for invoice exports (Sprint G.4).
   *
   * Error envelope (operator-facing):
   *   409 ACTIVE_EXPORT_ALREADY_RUNNING — sentinel collision (MVP.5).
   *     Body carries `runningJobId`. Sentinel is jobType-agnostic per
   *     D1+D8 — one bulk export at a time per school, invoice OR receipt.
   *   413 PAYLOAD_TOO_LARGE — paymentIds.length > BULK_EXPORT_CAPS.zip.
   *   501 NOT_IMPLEMENTED — format='merged_pdf' (deferred to Sprint H.3).
   *
   * Idempotency: `@Idempotent()` decorator → double-submit with same
   * Idempotency-Key header returns the original 202 body verbatim.
   *
   * Three-way route registration (CLAUDE.md §434-460):
   *   1. This controller method (Nest) — DONE
   *   2. `tenant-api-prod.json` (API GW) — REQUIRED, see Sprint G PR
   *   3. `nginx.template` — no change needed; `^/finance` covers
   */
  @Post('schools/:schoolId/payments/bulk-pdf-export')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  @Idempotent()
  async bulkReceiptPdfExport(
    @Param('schoolId') schoolId: string,
    @Body(new ZodValidationPipe(bulkReceiptPdfExportSchema)) dto: BulkReceiptPdfExportDto,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ jobId: string; message: string }> {
    // Sprint H.3 — merged_pdf now supported (was 501 in G.3). Per-format caps
    // apply: 2000 zip / 1000 merged_pdf. Zod schema deliberately has NO
    // `.max(N)` so this envelope is reachable (F.4 P2 review lesson).
    const cap = BULK_EXPORT_CAPS[dto.format];
    if (dto.paymentIds.length > cap) {
      throw new PayloadTooLargeException({
        code: 'PAYLOAD_TOO_LARGE',
        message: `paymentIds count ${dto.paymentIds.length} exceeds the ${cap} cap for ${dto.format} exports.`,
        limit: cap,
        requested: dto.paymentIds.length,
      });
    }

    const context = buildRequestContext(tenant, req, schoolId);

    // MVP.5 atomic create + active-export sentinel. The sentinel is
    // JOBTYPE-AGNOSTIC per D1+D8 — the SAME sentinel row blocks a
    // second bulk-invoice-pdf-export AND a bulk-receipt-pdf-export at
    // the school level. Operator's mental model: "one bulk export at
    // a time per school", regardless of flavor.
    const idempotencyKey = (req.headers['idempotency-key'] || req.headers['Idempotency-Key']) as
      | string
      | undefined;
    let job;
    try {
      job = await this.financeJobsService.create(
        {
          schoolId,
          operatorId: context.userId,
          jobType: 'bulk_receipt_pdf_export',
          requested: dto.paymentIds.length,
          outputFormat: dto.format,
          idempotencyKey,
        },
        context,
        {
          singleActiveExportGuard: {
            schoolId,
            jobType: 'bulk_receipt_pdf_export',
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

    // Dispatch worker on the next event-loop tick — same pattern as
    // F.4. The setImmediate lets the 202 fully flush BEFORE the CPU-
    // heavy render pipeline starts.
    // Cost-redesign C3.7 — inline (this process, after the 202 flushes) or
    // SQS (the finance worker function), per JOBS_TRANSPORT.
    const workerInput = { schoolId, paymentIds: dto.paymentIds, format: dto.format };
    await this.jobsDispatcher.dispatch(
      {
        jobId: job.jobId,
        jobType: 'bulk_receipt_pdf_export',
        schoolId,
        input: workerInput as unknown as Record<string, unknown>,
        run: () => this.bulkReceiptPdfExportWorker.run(job.jobId, workerInput, context),
      },
      context,
    );

    res.status(HttpStatus.ACCEPTED);
    return {
      jobId: job.jobId,
      message: 'Large exports run in the background and may take a few minutes.',
    };
  }

  // =========================================================================
  // VOID & REFUND
  // =========================================================================

  @Post('schools/:schoolId/payments/:paymentId/void')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async voidPayment(
    @Param('schoolId') schoolId: string,
    @Param('paymentId') paymentId: string,
    @Body() dto: VoidPaymentDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Payment> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentsService.voidPayment(schoolId, paymentId, dto.reason, context);
  }

  @Post('schools/:schoolId/payments/:paymentId/clearance')
  @UseGuards(FinanceFlagGuard('finCheques'), PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async setChequeClearance(
    @Param('schoolId') schoolId: string,
    @Param('paymentId') paymentId: string,
    @Body() dto: SetChequeClearanceDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Payment> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentsService.setChequeClearance(schoolId, paymentId, dto, context);
  }

  @Post('schools/:schoolId/payments/:paymentId/refund')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async refundPayment(
    @Param('schoolId') schoolId: string,
    @Param('paymentId') paymentId: string,
    @Body() dto: CreateRefundDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<Payment> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentsService.refundDirectly(schoolId, paymentId, dto, context);
  }

  // =========================================================================
  // RECONCILIATION
  // =========================================================================

  @Post('schools/:schoolId/payments/:paymentId/reconcile')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async reconcilePayment(
    @Param('schoolId') schoolId: string,
    @Param('paymentId') paymentId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<{ status: string; action: string }> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.paymentsService.reconcilePayment(schoolId, paymentId, context);
  }
}
