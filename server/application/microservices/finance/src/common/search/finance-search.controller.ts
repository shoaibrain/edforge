import { BadRequestException, Controller, Get, Logger, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import {
  globalSearchQuerySchema,
  type GlobalSearchGroupDto, type GlobalSearchResponseDto, type GlobalSearchRowDto, type Invoice, type Payment,
} from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantCredentials, type TenantContext } from '@app/auth';
import { PermissionGuard } from '../guards/permission.guard';
import { FinanceStaffGuard } from '../guards/finance-staff.guard';
import { buildRequestContext } from '../entities/base.entity';
import { InvoicesService } from '../../invoices/invoices.service';
import { PaymentsService } from '../../payments/payments.service';
import { FinanceFlagGuard } from '../flags/finance-flag.guard';
import { numberSearch } from './finance-search';
import { isInvoiceOverdue } from '../mappers/invoice.mapper';

const EMPTY: GlobalSearchGroupDto = { items: [], hasMore: false };

/** Whole days from `dueDate` to `today` (both YYYY-MM-DD). */
export function daysBetween(dueDate: string, today: string): number {
  return Math.round((Date.parse(`${today.slice(0, 10)}T00:00:00Z`) - Date.parse(`${dueDate.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
}

/**
 * `today` is the school's day in the tenant's time zone. Overdue and
 * `daysLate` both come from it, so they can never disagree with each other
 * or depend on the reader's device clock.
 */
export function invoiceRow(i: Invoice, schoolId: string, today: string): GlobalSearchRowDto {
  const overdue = isInvoiceOverdue(i, today);
  return {
    id: i.id,
    kind: 'invoice',
    schoolId,
    title: i.invoiceNumber,
    subtitle: [i.studentName, i.status].filter(Boolean).join(' · '),
    open: { invoiceId: i.id, studentId: i.studentId },
    invoice: {
      ...(i.studentName && { studentName: i.studentName }),
      ...(i.billingPeriod && { billingPeriod: i.billingPeriod }),
      amountDue: i.amountDue,
      currency: i.currency,
      dueDate: i.dueDate,
      status: i.status,
      isOverdue: overdue,
      ...(overdue && { daysLate: daysBetween(i.dueDate, today) }),
    },
  };
}

/** The invoices a name search finds: the ones a family still owes on. */
export const OPEN_INVOICE_STATUSES = ['issued', 'partially_paid', 'overdue'];

export function receiptRow(p: Payment, schoolId: string): GlobalSearchRowDto {
  const subtitle = [p.studentName ?? p.payerName, p.status].filter(Boolean).join(' · ');
  return {
    id: p.id,
    kind: 'receipt',
    schoolId,
    title: p.receiptNumber ?? p.id,
    ...(subtitle && { subtitle }),
    open: { paymentId: p.id, ...(p.studentId && { studentId: p.studentId }) },
  };
}

/**
 * #2401 — the finance part of the school search: invoices and receipts by
 * number (`INV…`, `RCP…`, a prefix on GSI3), under the school-wide invoice
 * and payment lists' guards. Other text is a student's name or number: it
 * finds that student's open invoices through the invoice list's own name
 * search, and no receipts.
 */
@Controller('finance/schools/:schoolId/search')
@UseGuards(JwtAuthGuard, FinanceFlagGuard('acadSchoolSearch'))
export class FinanceSearchController {
  private readonly logger = new Logger(FinanceSearchController.name);

  constructor(
    private readonly invoicesService: InvoicesService,
    private readonly paymentsService: PaymentsService,
  ) {}

  /** GET /finance/schools/:schoolId/search?q=&limit= */
  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async search(
    @Param('schoolId') schoolId: string,
    @Query() raw: Record<string, unknown>,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GlobalSearchResponseDto> {
    const parsed = globalSearchQuerySchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'SEARCH_QUERY_INVALID',
        message: 'q must be 2 to 100 characters and limit 1 to 20',
        meta: { fields: [...new Set(parsed.error.issues.map((i) => String(i.path[0])))] },
      });
    }
    const { q, limit } = parsed.data;
    const context = buildRequestContext(tenant, req, schoolId);
    const number = numberSearch(q);
    const readsInvoices = !number || number.kind === 'invoice';
    const today = readsInvoices ? await this.invoicesService.schoolToday(context) : '';

    const [invoices, receipts] = await Promise.allSettled([
      number?.kind === 'invoice'
        ? this.invoicesService.list(schoolId, context, { invoiceNumber: number.prefix, limit })
          .then((page): GlobalSearchGroupDto => ({ items: page.items.slice(0, limit).map((i) => invoiceRow(i, schoolId, today)), hasMore: page.hasMore }))
        : number
          ? Promise.resolve(EMPTY)
          : this.invoicesService.list(schoolId, context, { search: q, status: OPEN_INVOICE_STATUSES, limit })
            .then((page): GlobalSearchGroupDto => ({ items: page.items.slice(0, limit).map((i) => invoiceRow(i, schoolId, today)), hasMore: page.hasMore })),
      number?.kind === 'receipt'
        ? this.paymentsService.listBySchool(schoolId, context, { search: number.prefix, limit })
          .then((page): GlobalSearchGroupDto => ({ items: page.items.slice(0, limit).map((p) => receiptRow(p, schoolId)), hasMore: page.hasMore }))
        : Promise.resolve(EMPTY),
    ]);
    const settle = (key: string, r: PromiseSettledResult<GlobalSearchGroupDto>): GlobalSearchGroupDto => {
      if (r.status === 'fulfilled') return r.value;
      this.logger.warn(`search: the ${key} group failed — ${(r.reason as Error)?.message ?? r.reason}`);
      return { items: [], hasMore: false, unavailable: true };
    };
    return { schoolId, q, groups: { invoices: settle('invoices', invoices), receipts: settle('receipts', receipts) } };
  }
}
