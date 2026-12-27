/**
 * Enrollment Billing Service
 *
 * Handles enrollment→billing logic: auto-invoice generation,
 * idempotency via enrollmentId, withdrawal cancellation.
 */

import { Injectable, Logger } from '@nestjs/common';
import { FeeStructuresService } from '../fee-structures/fee-structures.service';
import {
  InvoicesService,
  findBilledAnnualFees,
  findBilledOneTimeFees,
  yearBoundMatch,
} from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { ProRateService, type ProRateDiscount } from '../common/services/pro-rate.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService, proRateLookupUnavailable } from '../common/services/identity-client.service';
import { assertStudentConfirmedInSchool } from '../common/utils/student-school';
import type { RequestContext } from '../common/entities/base.entity';
import { calculateDueDate } from '../common/utils/due-date.util';
import { financeFlagOn } from '../common/flags/finance-flags';
import { monthNumberOf } from '../common/utils/billed-months';
import type { Invoice } from '@aibrains/shared-types';

/** The billing period every enrollment invoice carries. */
const ENROLLMENT_BILLING_PERIOD = 'Enrollment';

export interface EnrollmentBillingParams {
  tenantId: string;
  schoolId: string;
  studentId: string;
  gradeLevel: string;
  enrollmentDate: string;
  academicYearId: string;
  studentName?: string;
  enrollmentId?: string;
  enrollmentType?: string;
  /** Academic year start date — used for pro-rate calculation */
  termStartDate?: string;
  /** Academic year end date — used for pro-rate calculation */
  termEndDate?: string;
  /**
   * How academics created the enrollment. Only 'admission' and 'transfer' are
   * pro-rated; 'import' carries the import day, and an absent source (an older
   * academics, or a row written before the field existed) bills in full.
   */
  entrySource?: string;
}

@Injectable()
export class EnrollmentBillingService {
  private readonly logger = new Logger(EnrollmentBillingService.name);

  constructor(
    private readonly feeStructuresService: FeeStructuresService,
    private readonly invoicesService: InvoicesService,
    private readonly studentAccountsService: StudentAccountsService,
    private readonly proRateService: ProRateService,
    private readonly eventsService: FinanceEventsService,
    private readonly identityClient: IdentityClientService,
  ) {}

  /**
   * Handle student enrollment: create billing account + auto-generate issued invoice.
   * Uses enrollmentId for idempotency when available.
   */
  async handleEnrollment(params: EnrollmentBillingParams, context: RequestContext): Promise<{
    accountId: string;
    invoiceId?: string;
    feeCount: number;
  }> {
    // 1. Resolve the student: their name if not provided, and their school.
    // Academics writes the student's school before sending this event, so a
    // student it places elsewhere is not billed here (F-19).
    let studentName = params.studentName || '';
    // An academics outage throws 503 so academics retries the event; only a
    // 404 (not at this school) refuses it.
    const info = await this.identityClient.getStudentInfo(
      params.studentId,
      { ...context, schoolId: params.schoolId },
      { strict: true },
    );
    if (!info) {
      this.logger.warn({ action: 'enrollment_billing.student_unverified', studentId: params.studentId, reason: 'not found at school' });
    }
    assertStudentConfirmedInSchool(info, params.studentId, params.schoolId);
    if (!studentName && info) studentName = `${info.firstName} ${info.lastName}`.trim();

    // 2. Create/get billing account (idempotent)
    const account = await this.studentAccountsService.getOrCreate(
      params.schoolId, params.studentId, studentName, context,
    );

    // 3. Idempotency check via enrollmentId (if provided by academics service).
    // Always fetch the student's existing invoices once so step 5 can also
    // guard one-time and annual fees already billed via bulk/manual invoices (#1553).
    const existingInvoices = await this.invoicesService.listForStudents(
      params.schoolId, [params.studentId], context, { limit: 100 },
    );
    if (params.enrollmentId) {
      const existingInvoice = existingInvoices.items.find(
        (inv: any) => inv.enrollmentId === params.enrollmentId,
      );
      if (existingInvoice) {
        // The webhook always auto-issues, so a draft carrying this enrollment
        // is one whose issuing transaction failed. A re-delivery finishes it.
        if (existingInvoice.status === 'draft') {
          await this.invoicesService.issue(params.schoolId, existingInvoice.id, context);
        }
        this.logger.log({
          action: 'enrollment_billing.idempotent_skip',
          enrollmentId: params.enrollmentId,
          existingInvoiceId: existingInvoice.id,
        });
        return {
          accountId: account.accountId,
          invoiceId: existingInvoice.id,
          feeCount: existingInvoice.lineItems?.length || 0,
        };
      }
    }

    // 4. Look up auto-apply fee structures (pre-filtered by enrollment type),
    // keeping the enrollment's academic year only: generation refuses another
    // year's fee (FIN-2.10), and enrolling bills the year enrolled into.
    const autoApply = await this.feeStructuresService.getEnrollmentFees(
      params.schoolId, params.gradeLevel, context, params.enrollmentType,
    );
    const academicYear = await this.academicYearLabel(params, autoApply, context);
    const yearFees = autoApply.filter((f: { academicYear?: string; academicYearId?: string }) =>
      f.academicYearId
        ? f.academicYearId === params.academicYearId
        : !f.academicYear || f.academicYear === academicYear,
    );
    if (yearFees.length < autoApply.length) {
      this.logger.log({
        action: 'enrollment_billing.other_year_fees_skipped',
        studentId: params.studentId,
        skipped: autoApply.length - yearFees.length,
      });
    }
    const fees = await this.withoutUnbilledMonthly(yearFees, params, context);

    if (fees.length === 0) {
      return { accountId: account.accountId, feeCount: 0 };
    }

    // 5. Guard against duplicate fees across every billing path (#1553):
    // - Without enrollmentId: filter any fee structure already present on an existing invoice.
    // - With enrollmentId: filter one-time and annual fees already billed on any active
    //   invoice for this student & academic year (e.g. a prior bulk invoice).
    if (!params.enrollmentId) {
      const existingFeeIds = new Set(
        existingInvoices.items.flatMap(inv =>
          (inv.lineItems || []).map((li: any) => li.feeStructureId).filter(Boolean),
        ),
      );
      const newFees = fees.filter(f => !existingFeeIds.has(f.feeStructureId));
      if (newFees.length === 0) {
        this.logger.log(`No new fees to invoice for student ${params.studentId} (duplicates filtered)`);
        return { accountId: account.accountId, feeCount: 0 };
      }
      return this.generateAndPublish(params, account, newFees, academicYear, context);
    }

    const families = typeof this.feeStructuresService.getFeeFamilies === 'function'
      ? await this.feeStructuresService.getFeeFamilies(params.schoolId, fees, context)
      : undefined;
    const oneTimeIds = fees.filter((f: any) => f.frequency === 'one_time').map((f: any) => f.feeStructureId);
    const annualIds = fees.filter((f: any) => f.frequency === 'annual').map((f: any) => f.feeStructureId);
    const bound = yearBoundMatch(fees, (await this.identityClient.getAcademicYears(params.schoolId, { ...context, schoolId: params.schoolId })) ?? []);
    const alreadyOneTime = oneTimeIds.length > 0
      ? findBilledOneTimeFees(existingInvoices.items as any, oneTimeIds, academicYear, families, params.academicYearId, bound)
      : new Map();
    const alreadyAnnual = annualIds.length > 0
      ? findBilledAnnualFees(existingInvoices.items as any, annualIds, academicYear, families, params.academicYearId, bound)
      : new Map();
    const filteredFees = fees.filter(
      (f: any) => !alreadyOneTime.has(f.feeStructureId) && !alreadyAnnual.has(f.feeStructureId),
    );
    if (filteredFees.length < fees.length) {
      this.logger.log({
        action: 'enrollment_billing.already_billed_fees_skipped',
        studentId: params.studentId,
        enrollmentId: params.enrollmentId,
        skipped: fees.length - filteredFees.length,
      });
    }
    if (filteredFees.length === 0) {
      return { accountId: account.accountId, feeCount: 0 };
    }

    return this.generateAndPublish(params, account, filteredFees, academicYear, context);
  }

  /** Joining in a month the school does not bill leaves monthly fees off; the next billed month is charged in full. */
  private async withoutUnbilledMonthly<T extends { frequency?: string }>(
    fees: T[],
    params: EnrollmentBillingParams,
    context: RequestContext,
  ): Promise<T[]> {
    if (!(await financeFlagOn('finBilledMonths', context.tenantId))) return fees;
    if (!fees.some((f) => f.frequency === 'monthly')) return fees;
    const billed = await this.invoicesService.billedMonths(params.schoolId, context);
    if (!billed || billed.months.has(monthNumberOf(params.enrollmentDate, billed.calendarSystem))) return fees;
    return fees.filter((f) => f.frequency !== 'monthly');
  }

  /**
   * The academic-year LABEL the invoice stores (F-10.4). Academics sends the
   * year id; every billing guard compares `invoice.academicYear` with the
   * label an operator bills under, so an id-stamped enrollment invoice was
   * invisible to them and its admission fee could be billed again.
   */
  private async academicYearLabel(
    params: EnrollmentBillingParams,
    fees: Array<{ academicYear?: string; academicYearId?: string }>,
    context: RequestContext,
  ): Promise<string> {
    const years = await this.identityClient.getAcademicYears(params.schoolId, { ...context, schoolId: params.schoolId });
    const named = years?.find((y) => y.yearId === params.academicYearId)?.name;
    if (named) return named;
    const fromFee = fees.find((f) => f.academicYearId === params.academicYearId && f.academicYear)?.academicYear;
    if (fromFee) return fromFee;
    this.logger.warn({ action: 'enrollment_billing.academic_year_unresolved', academicYearId: params.academicYearId });
    return params.academicYearId;
  }

  private async generateAndPublish(
    params: EnrollmentBillingParams,
    account: { accountId: string; studentId: string },
    fees: any[],
    academicYear: string,
    context: RequestContext,
  ): Promise<{ accountId: string; invoiceId?: string; feeCount: number }> {
    // Use the first fee's dueDateRule (all enrollment fees typically share the same rule)
    const dueDateRule = fees[0]?.dueDateRule;
    const dueDate = calculateDueDate(dueDateRule, params.enrollmentDate);

    // The enrollment invoice bills the period the student joined in.
    let discounts: ProRateDiscount[] = [];
    let billed = fees;
    if (params.termStartDate && params.termEndDate) {
      const terms = fees.some((f: { proRateOnMidTermEntry?: boolean; frequency?: string }) => f.proRateOnMidTermEntry && f.frequency === 'term')
        ? await this.identityClient.getTermsForYear(params.schoolId, params.academicYearId, { ...context, schoolId: params.schoolId })
        : undefined;
      if (terms === null) throw proRateLookupUnavailable('the school\'s terms');
      const plan = this.proRateService.plan(
        fees,
        { startDate: params.termStartDate, endDate: params.termEndDate, ...(terms && { terms }) },
        { joinDate: params.enrollmentDate, enrollmentType: params.enrollmentType ?? null, entrySource: params.entrySource },
        { kind: 'joining' },
      );
      discounts = plan.discounts;
      const refused = new Set(plan.refusals.flatMap(r => r.feeStructureIds));
      if (refused.size > 0) {
        billed = fees.filter(f => !refused.has(f.feeStructureId));
        this.logger.warn({
          action: 'enrollment_billing.pro_rate_refused',
          studentId: params.studentId,
          enrollmentId: params.enrollmentId,
          refusals: plan.refusals.map(r => ({ reason: r.reason, feeStructureIds: r.feeStructureIds })),
        });
      }
      for (const d of discounts) {
        this.logger.log({ action: 'enrollment_billing.pro_rate_applied', feeStructureId: d.feeStructureId, discount: d.amount });
      }
    }
    if (billed.length === 0) {
      return { accountId: account.accountId, feeCount: 0 };
    }

    const generateUnbilled = async (): Promise<Invoice | null> => {
      // Fees an earlier enrollment invoice this year already billed are left
      // out, as refused pro-rate fees are, so a re-enrollment bills the rest.
      const claimed = await this.invoicesService.feesClaimedForPeriod(
        params.schoolId,
        account.studentId,
        billed,
        ENROLLMENT_BILLING_PERIOD,
        { enrollmentInvoice: !!params.enrollmentId, academicYear },
        context,
      );
      const unbilled = billed.filter(f => !claimed.has(f.feeStructureId));
      if (claimed.size > 0) {
        this.logger.log({
          action: 'enrollment_billing.already_billed_skipped',
          studentId: params.studentId,
          enrollmentId: params.enrollmentId,
          feeStructureIds: [...claimed],
        });
      }
      if (unbilled.length === 0) return null;
      const unbilledIds = new Set(unbilled.map(f => f.feeStructureId));
      return this.generateEnrollmentInvoice(
        params,
        account,
        unbilled,
        discounts.filter(d => unbilledIds.has(d.feeStructureId)),
        academicYear,
        dueDate,
        context,
      );
    };

    let invoice: Invoice | null;
    try {
      invoice = await generateUnbilled();
    } catch (error) {
      // Another invoice claimed one of these fees between the read and the
      // write: read the claims again and bill what is still unbilled.
      if ((error as { response?: { code?: string } })?.response?.code !== 'DUPLICATE_PERIOD') throw error;
      invoice = await generateUnbilled();
    }
    if (!invoice) {
      return { accountId: account.accountId, feeCount: 0 };
    }

    this.logger.log({
      action: 'enrollment_billing.invoice_generated',
      studentId: params.studentId,
      invoiceId: invoice.id,
      feeCount: invoice.lineItems?.length ?? 0,
      grandTotal: invoice.grandTotal,
      enrollmentId: params.enrollmentId,
      status: invoice.status,
    });

    // Publish billing event
    this.eventsService.publishBillingAccountCreated(
      params.tenantId, params.schoolId, params.studentId, account.accountId, invoice.id,
    ).catch(err => this.logger.error(`Failed to publish BillingAccountCreated: ${err.message}`));

    return { accountId: account.accountId, invoiceId: invoice.id, feeCount: invoice.lineItems?.length ?? 0 };
  }

  /**
   * EPIC-FB FB-3.8: the auto-apply fees route through the same
   * settled-semantics agreement hook inside generate() (partition, suppress,
   * append and the duplicate-billing guard), with the enrollment date as the
   * billing date via `issuedDate`. The enrollmentId idempotency check in
   * handleEnrollment stays outermost, so a re-delivered webhook
   * short-circuits before the agreement guard can 409.
   */
  private generateEnrollmentInvoice(
    params: EnrollmentBillingParams,
    account: { accountId: string; studentId: string },
    fees: any[],
    discounts: ProRateDiscount[],
    academicYear: string,
    dueDate: string,
    context: RequestContext,
  ): Promise<Invoice> {
    return this.invoicesService.generate(
      params.schoolId,
      {
        feeStructureIds: fees.map(f => f.feeStructureId),
        studentId: account.studentId,
        academicYear,
        academicYearId: params.academicYearId,
        billingPeriod: ENROLLMENT_BILLING_PERIOD,
        dueDate,
        notes: `Auto-generated on enrollment (${params.enrollmentDate})`,
        autoIssue: true,
        issuedDate: params.enrollmentDate,
        enrollmentId: params.enrollmentId,
        gradeLevel: params.gradeLevel,
        proRateDiscounts: discounts,
      },
      context,
    );
  }

  /**
   * Handle student withdrawal: cancel draft invoices, flag active ones
   */
  async handleWithdrawal(
    schoolId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<{ cancelledCount: number; skippedCount: number }> {
    // Only a real student of this school, in the caller's tenant, has invoices
    // to cancel (CORE-1.B12). Strict: an academics outage fails the webhook
    // rather than reading as "no such student".
    const student = await this.identityClient.getStudentInfo(studentId, context, { strict: true });
    if (!student || (student.schoolId && student.schoolId !== schoolId)) {
      this.logger.warn({ action: 'withdrawal.unknown_student', studentId, schoolId, found: !!student });
      return { cancelledCount: 0, skippedCount: 0 };
    }

    const invoiceResult = await this.invoicesService.listForStudents(
      schoolId, [studentId], context, { limit: 500 },
    );

    let cancelledCount = 0;
    let skippedCount = 0;

    for (const invoice of invoiceResult.items) {
      if (invoice.status === 'draft') {
        try {
          await this.invoicesService.update(
            schoolId, invoice.id,
            { status: 'cancelled' as any, notes: 'Student withdrawn from school' },
            context,
          );
          cancelledCount++;
        } catch (err: any) {
          this.logger.warn(`Failed to cancel invoice ${invoice.id}: ${err.message}`);
        }
      } else if (invoice.status === 'issued' || invoice.status === 'partially_paid') {
        this.logger.warn({
          action: 'withdrawal.active_invoice_skipped',
          invoiceId: invoice.id,
          status: invoice.status,
          studentId,
        });
        skippedCount++;
      }
    }

    return { cancelledCount, skippedCount };
  }
}
