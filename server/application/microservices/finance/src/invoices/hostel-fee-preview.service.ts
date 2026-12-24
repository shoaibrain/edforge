/**
 * #2391 — what a boarder's hostel fee comes to for one billing period, before
 * it is billed. Read-only, and worked out by the same steps the invoice takes
 * (`stayPeriodFor`, the stay windows, `hostelStayShare`), so the warden's
 * preview and the accountant's invoice show the same figure. A lookup that
 * fails is a 503, never the full fee.
 */
import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { HostelFeePreviewItemDto, HostelFeePreviewResponseDto } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities/base.entity';
import { feeAssignmentChainId } from '../common/entities/student-fee-assignment.entity';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import { financeFlagOn } from '../common/flags/finance-flags';
import { IdentityClientService, proRateLookupUnavailable } from '../common/services/identity-client.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { normaliseBillingPeriod } from '../common/utils/billing-period';
import { fromPaisa, toPaisa } from '../common/utils/money';
import { FeeStructuresService } from '../fee-structures/fee-structures.service';
import { FeeAssignmentResolver } from '../fee-assignments/fee-assignment.resolver';
import { isStayProRatedFee } from '../fee-assignments/hostel-stay-billing';
import { hostelStayShare, type DayRange, type StayWindow } from '../fee-assignments/hostel-stay-share';
import { InvoicesService } from './invoices.service';

export interface HostelFeePreviewInput {
  studentId: string;
  academicYear: string;
  billingPeriod: string;
}

const NOT_BILLING = new Set(['cancelled']);
const INVOICE_PAGE = 100;

/** The stays' days inside the period, merged into date ranges. */
export function coveredRanges(period: DayRange, stays: readonly StayWindow[]): Array<{ from: string; to: string }> {
  const runs = stays
    .map(s => ({ from: s.from.slice(0, 10) < period.start ? period.start : s.from.slice(0, 10), to: !s.to || s.to.slice(0, 10) > period.end ? period.end : s.to.slice(0, 10) }))
    .filter(r => r.from <= r.to)
    .sort((a, b) => a.from.localeCompare(b.from));
  const out: Array<{ from: string; to: string }> = [];
  for (const run of runs) {
    const last = out[out.length - 1];
    if (last && dayAfter(last.to) >= run.from) {
      if (run.to > last.to) last.to = run.to;
    } else {
      out.push({ ...run });
    }
  }
  return out;
}

function dayAfter(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

@Injectable()
export class HostelFeePreviewService {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly feeStructures: FeeStructuresService,
    private readonly resolver: FeeAssignmentResolver,
    private readonly identityClient: IdentityClientService,
    private readonly tenantSettings: TenantSettingsService,
  ) {}

  async preview(schoolId: string, input: HostelFeePreviewInput, context: RequestContext): Promise<HostelFeePreviewResponseDto> {
    if (!(await financeFlagOn('finHostelProration', context.tenantId))) {
      throw new ConflictException({ code: 'HOSTEL_PRORATION_DISABLED', message: 'Part-period hostel billing is not turned on for this school', meta: { flag: 'finHostelProration' } });
    }
    const years = await this.identityClient.getAcademicYears(schoolId, context);
    if (!years) throw proRateLookupUnavailable('the school\'s academic years');
    const wanted = input.academicYear.trim().toLowerCase();
    const year = years.find(y => y.yearId === input.academicYear || y.name.trim().toLowerCase() === wanted);
    if (!year) throw periodUnknown(input, 'academic_year_unknown');

    const [catalog, currency] = await Promise.all([
      this.feeStructures.listActiveForYear(schoolId, year.name, context),
      this.tenantSettings.getCurrency(context),
    ]);
    const hostelFees = catalog.filter(f => isStayProRatedFee(f) && !f.deletedAt && !f.isOverride);
    const base = { studentId: input.studentId, academicYear: year.name, billingPeriod: input.billingPeriod, currency };
    if (hostelFees.length === 0) return { ...base, items: [], total: 0 };

    const period = await this.invoices.stayPeriodFor(schoolId, { academicYear: year.name, billingPeriod: input.billingPeriod }, hostelFees, context);
    if (!period) throw periodUnknown(input, 'period_not_mapped');
    const inPeriod = hostelFees.filter(f => f.effectiveFrom.slice(0, 10) <= period.end && (!f.effectiveTo || f.effectiveTo.slice(0, 10) >= period.start));
    const windows = await this.resolver.stayWindowsForStudent(schoolId, input.studentId, inPeriod, context);

    const priced: Array<Omit<HostelFeePreviewItemDto, 'billedOn'> & { chainId: string }> = [];
    for (const fee of inPeriod) {
      const chainId = feeAssignmentChainId(fee);
      const stays = windows.get(chainId);
      if (!stays) continue;
      const share = hostelStayShare(toPaisa(fee.amount), period, stays);
      if (!share) continue;
      priced.push({
        chainId,
        feeStructureId: fee.feeStructureId,
        feeName: fee.name,
        frequency: fee.frequency,
        period,
        periodDays: share.periodDays,
        coveredDays: share.coveredDays,
        stays: coveredRanges(period, stays),
        feeAmount: fromPaisa(share.feePaisa),
        amount: fromPaisa(share.sharePaisa),
        discount: fromPaisa(share.discountPaisa),
      });
    }
    if (priced.length === 0) return { ...base, items: [], total: 0 };

    const billed = await this.billedOn(schoolId, input, year.name, inPeriod, context);
    const items = priced.map(({ chainId, ...item }) => ({ ...item, billedOn: billed.get(chainId) ?? null }));
    return { ...base, items, total: fromPaisa(items.reduce((n, i) => n + toPaisa(i.amount), 0)) };
  }

  /** Fee chain id → the student's live invoice for the period that already bills it. */
  private async billedOn(
    schoolId: string,
    input: HostelFeePreviewInput,
    academicYear: string,
    fees: readonly FeeStructureEntity[],
    context: RequestContext,
  ): Promise<Map<string, { invoiceId: string; invoiceNumber: string }>> {
    const chainOf = new Map(fees.map(f => [f.feeStructureId, feeAssignmentChainId(f)]));
    const wanted = normaliseBillingPeriod(input.billingPeriod);
    const invoices: Array<{ id: string; invoiceNumber: string; feeIds: string[] }> = [];
    let cursor: string | undefined;
    do {
      const page = await this.invoices.listForStudents(schoolId, [input.studentId], context, { academicYear, limit: INVOICE_PAGE, ...(cursor && { cursor }) });
      for (const inv of page.items) {
        if (NOT_BILLING.has(inv.status) || !inv.billingPeriod || normaliseBillingPeriod(inv.billingPeriod) !== wanted) continue;
        invoices.push({ id: inv.id, invoiceNumber: inv.invoiceNumber, feeIds: inv.lineItems.flatMap(l => (l.feeStructureId ? [l.feeStructureId] : [])) });
      }
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    // A line billed under another price version of the fee still bills the same chain.
    const unknown = [...new Set(invoices.flatMap(i => i.feeIds).filter(id => !chainOf.has(id)))];
    if (unknown.length) {
      for (const f of await this.feeStructures.getByIds(schoolId, unknown, context)) chainOf.set(f.feeStructureId, feeAssignmentChainId(f));
    }
    const out = new Map<string, { invoiceId: string; invoiceNumber: string }>();
    for (const inv of invoices) {
      for (const feeId of inv.feeIds) {
        const chainId = chainOf.get(feeId);
        if (chainId && !out.has(chainId)) out.set(chainId, { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber });
      }
    }
    return out;
  }
}

function periodUnknown(input: HostelFeePreviewInput, reason: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'BILLING_PERIOD_UNKNOWN',
    message: 'This billing period names no days of the school year',
    meta: { academicYear: input.academicYear, billingPeriod: input.billingPeriod, reason },
  });
}
