import { BILLED_STATUSES, billedChargeOf, collectionRateOf, isBilled, isOpen, isOverdueOn } from '../common/metrics/finance-definitions';
/**
 * Dashboard Service
 *
 * Provides aggregated financial metrics for the admin dashboard.
 * Queries invoices and payments in the school partition and computes
 * totals, counts, and collection rates server-side.
 *
 * A summary is held in memory for up to 5 minutes and answered again only while
 * the tenant's write stamp has not moved, so a payment handled by any instance
 * shows in the next read. Nothing is held while writes may still land.
 */

import { BadRequestException, ServiceUnavailableException, Injectable, Logger, Optional } from '@nestjs/common';
import { bsToGregorian } from '@aibrains/shared-types';
import { localIsoDate } from '@app/common-utils';
import { DynamoDBClientService, WRITE_SETTLE_MS } from '../common/services/dynamodb-client.service';
import { IdentityClientService, type AcademicYearRow } from '../common/services/identity-client.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { InvoiceEntity } from '../common/entities/invoice.entity';
import { PaymentEntity } from '../common/entities/payment.entity';
import { BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { fromPaisa, subMoney, toPaisa } from '../common/utils/money';
import { paidShareOfLines } from '../common/utils/invoice-amounts';
import { addDays, daysBetween } from '../common/utils/school-days';
import { resolvePaymentTargets, targetSummary } from '../payments/payment-targets';
import { calendarMonthOf, type CalendarSystem } from '../invoices/invoice-totals';
import { dailyCollections, type DailyCollection } from './daily-collections';
import { lastYearSameDate, type LastYearSameDate } from './last-year-same-date';
import { addDraftRun, sortDraftRuns, type DraftRun, type DraftRunTally } from './draft-runs';
import { addLate, addToSection, lateRows, sectionRows, type LateInSection, type LateTally, type SectionBreakdown, type SectionTally } from './by-section';
import { addNotDue, feeShare, notDueRows, type NotDueFee, type NotDueTally } from './by-fee';
import { financeFlagOn } from '../common/flags/finance-flags';
import { nameByCurrentYear } from '../common/utils/year-names';
import { sameYear } from '../fee-structures/fee-billable';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';

/** W1C-2.3 (#1552 Phase 1) — today's collected cash in the school's timezone. */
export interface CashTodaySummary {
  date: string; // YYYY-MM-DD in tenant timezone
  total: number;
  paymentCount: number;
  byMethod: Record<string, number>;
  lastPaymentAt: string | null;
  /** When the day's first payment was taken; with flag `finPageReads` on. */
  firstPaymentAt?: string | null;
}

export interface TermWindow {
  termId: string;
  name: string;
  startDate: string;
  endDate: string;
}

export type OpenFigures = { figures: 'open' } & Pick<DashboardSummary,
  'overdue' | 'invoicesByStatus' | 'pastDuePartiallyPaid' | 'draftTotals' | 'overdueAccounts' | 'truncated'>;

export interface DashboardFilters {
  /** Set by `getOpenFigures`: read open and draft bills only. */
  openOnly?: boolean;
  from?: string;   // ISO date YYYY-MM-DD
  to?: string;     // ISO date YYYY-MM-DD
  academicYear?: string;
  /** #1501 — the year by id; its label scopes invoices and its dates scope payments when `from` and `to` are absent. */
  academicYearId?: string;
  /** #2674 — one term of `academicYearId`; sets `from` and `to` (flag `finPageReads`). */
  termId?: string;
  /** The term `termId` named, once found. */
  term?: TermWindow;
  /** #1501 — one school month `YYYY-MM` (Bikram Sambat on a BS school); sets `from` and `to`. */
  month?: string;
  /**
   * EPIC-FB FB-0.3(b) — when true (the default), draft invoices are
   * excluded from the headline money figures (totalInvoiced /
   * totalCollected / outstanding / collectionRate). `invoicesByStatus`
   * keeps reporting drafts as a count either way, and `draftTotals`
   * carries the explicit draft exposure. `excludeDrafts=false` folds
   * drafts back into totalInvoiced + outstanding (the draft-inclusive
   * legacy view).
   */
  excludeDrafts?: boolean;
  /** One fee type: narrows `bySection` and `lateBySection` to its share of each bill (flag `finPageReads`). */
  feeType?: string;
}

export interface GradeLevelBreakdown {
  gradeLevel: string;
  invoiceCount: number;
  totalInvoiced: number;
  totalCollected: number;
  outstanding: number;
}

export interface FeeTypeBreakdown {
  feeType: string;
  invoiceCount: number;
  totalAmount: number;
  collectedAmount: number;
}

export interface AgingSubTotal {
  count: number;
  amount: number;
}

export interface AgingBucket {
  label: string;
  minDays: number;
  maxDays: number | null;
  count: number;
  amount: number;
  /** Distinct student accounts with an invoice in the bucket. */
  accountCount: number;
  /** `Current` only: open invoices not yet due (due after today, school day). */
  notDue?: AgingSubTotal;
  /** `Current` only: open invoices due today (school day). */
  dueToday?: AgingSubTotal;
}

/** Open invoices due from today through the next six days (school timezone), not yet overdue. */
export interface DueSoonBucket {
  from: string;
  to: string;
  count: number;
  accountCount: number;
  amount: number;
}

export interface MonthlyCollection {
  /** The school month (`YYYY-MM` in the tenant's calendar, gregorian or Bikram Sambat). */
  month: string;
  collected: number;
  invoiced: number;
  paymentCount: number;
  /** Working field of `months`; not part of `monthlyCollections` output. Paid so far on the invoices issued in the month. */
  paidOnBills?: number;
  /** Money in by payment date, net of refunds: `cash`, `bank` (bank transfer), `cheque`, `wallet` (every online gateway). */
  byMethod?: MethodTotals;
  /** First and last AD day of the school month. */
  startDate?: string;
  endDate?: string;
}

export interface MethodTotals {
  cash: number;
  bank: number;
  cheque: number;
  wallet: number;
}

/** #1501 — one school month of the dashboard strip. `billed` is net of discounts and credits; `moneyIn` is by payment date. */
export interface DashboardMonth {
  month: string;
  startDate?: string;
  endDate?: string;
  billed: number;
  paidOnBills: number;
  moneyIn: number;
  payments: number;
  byMethod: MethodTotals;
}

export const chequesNotCleared = (collected: PaymentEntity[]): { count: number; amount: number } => {
  const pending = collected.filter(p => p.clearance === 'pending');
  return { count: pending.length, amount: roundMoney(pending.reduce((sum, p) => sum + netOfRefunds(p), 0)) };
};

const methodBucket = (gateway: string | undefined): keyof MethodTotals =>
  gateway === 'cash' ? 'cash' : gateway === 'bank_transfer' ? 'bank' : gateway === 'cheque' ? 'cheque' : 'wallet';

export interface OverdueAccountsScope {
  academicYear?: string;
  from?: string;
  to?: string;
}

export interface DashboardSummary {
  totalInvoiced: number;
  /**
   * Money received in the range by payment date (`paidAt`, school day), net of
   * completed refunds; voided payments are out. The same figure as
   * `GET payments/summary` `netCollected`, and it includes previous-balance
   * money (see `previousBalanceCollected`).
   */
  totalCollected: number;
  /** Payments counted in `totalCollected`. */
  collectedPaymentCount: number;
  /**
   * Of `totalCollected`, what went to previous (opening) balances (gross of
   * refunds). `collectionRate` stays on invoices (paid on invoices over
   * invoiced), so it never counts this.
   */
  previousBalanceCollected: number;
  outstanding: number;
  /**
   * FIN-8.10 (F-14): `outstanding` is Σ `amountDue` of issued invoices. It
   * leaves out previous dues (opening balances); the Student Accounts
   * summary's `totalOutstanding` (Σ account balance) includes them. The FE
   * labels this one "Invoiced outstanding".
   */
  outstandingSource: 'invoices';
  /**
   * FIN-2: previous dues (opening balances) still owed today, Σ
   * `openingBalance − openingBalanceSettled` over billing accounts. Never part
   * of `outstanding`, and not narrowed by the date filters.
   */
  previousBalanceOutstanding: number;
  /** FIN-2: students who still owe a previous balance. */
  previousBalanceAccounts: number;
  /** Students with money in `outstanding`, leavers included. */
  studentsOwing: number;
  /**
   * FIN-8.10 (F-14): a read stopped at `MAX_ITEMS` with rows left, so every
   * figure is partial. The walk is newest sort key first, so the oldest rows
   * are the ones missing.
   */
  truncated: boolean;
  /**
   * EPIC-FB FB-0.1(d) — overdue EXPOSURE: stored-`overdue` amountDue PLUS
   * past-due `partially_paid` amountDue. The sweep no longer erases the
   * partial-payment signal, so the exposure figure derives it read-side.
   */
  overdue: number;
  /** #1794: collectedOnBills ÷ totalInvoiced; null when nothing is billed. */
  collectionRate: number | null;
  /** #1794: paid against this view's bills (the collection rate's numerator); previous dues excluded. */
  collectedOnBills: number;
  /**
   * Counts by EFFECTIVE status, each invoice in exactly one bucket, so the
   * buckets add up to the invoice count (#1502). An open invoice (issued,
   * partly paid or stored overdue) past its due date on the school's day is
   * `overdue`, whatever its stored status, so the overdue count and the
   * overdue amount cover the same invoices. `issued` and `partially_paid`
   * are the not-yet-due ones. `pastDuePartiallyPaid` says how many of the
   * overdue ones were partly paid.
   */
  invoicesByStatus: Record<string, number>;
  /** FB-0.1(d) — the overlap block: past-due partially_paid count + amountDue. */
  pastDuePartiallyPaid: { count: number; amount: number };
  /** FB-0.3(b) — draft exposure (count + grandTotal sum), always reported; `byRun` (#1612) says which grade and period wait. */
  draftTotals: { count: number; amount: number; byRun: DraftRun[] };
  /**
   * #1505 — cheques recorded and not yet cleared (count and amount, net of refunds).
   * Present once any cheque in the school carries a clearance, so it stays on
   * (at zero) after the last one clears; absent before clearance is switched on.
   */
  chequesNotCleared?: { count: number; amount: number };
  /**
   * EPIC-FB FB-5.5 — agreement coverage tile (additive).
   *
   * `studentsCovered` / `activeAgreements` are a NOW-state (today's date),
   * independent of the from/to range filters; `invoicedViaAgreement`
   * derives from the SAME filtered invoice rows the other tiles aggregate
   * (invoices carrying an `agreementId` header) and respects the same
   * draft exclusion as the headline money figures.
   */
  agreementCoverage: {
    studentsCovered: number;
    activeAgreements: number;
    invoicedViaAgreement: { count: number; amount: number };
  };
  /** W1C-2.3 (#1552 Phase 1) — today's collections in tenant timezone (NOW-state). */
  cashToday: CashTodaySummary;
  paymentsByGateway: Record<string, number>;
  byGradeLevel: GradeLevelBreakdown[];
  /**
   * #2365 — `byGradeLevel` split by the student's class section, from the same
   * invoices, in paisa: each grade's rows add up exactly to its `byGradeLevel`
   * row, and all rows to `totalInvoiced`, `collectedOnBills` and `outstanding`
   * (drafts excluded). `section: null` holds what has no section. Present only
   * with flag `finOwedBySection` on and the sections readable.
   */
  bySection?: SectionBreakdown[];
  /** The fee type `bySection` and `lateBySection` were narrowed to; absent when they cover every fee. */
  bySectionFeeType?: string;
  /** #2674 — the term the figures cover; absent when none was asked for. */
  term?: TermWindow;
  /**
   * Billed and not yet due, per fee; adds up to the `notDue` amount of the
   * first `agingReport` bucket. With flag `finPageReads` on.
   */
  notDueByFee?: NotDueFee[];
  /** Who is past due in each section of `bySection`, over the same invoices; absent with `bySection`. */
  lateBySection?: LateInSection[];
  /** For each month of `months` with bills unpaid: how many, and the days the oldest is past due (0 when none is). */
  stillOutByMonth: Array<{ month: string; bills: number; daysLate: number }>;
  /** #2365 — the academic year whose class sections `bySection` uses. */
  bySectionYear?: { academicYearId: string; academicYear: string };
  byFeeType: FeeTypeBreakdown[];
  /** Σ net amount of the payments counted in `paymentsByGateway` (completed and partially refunded, net of refunds), by the same gateway keys; sums to `totalCollected`. */
  paymentsByGatewayAmount: Record<string, number>;
  agingReport: AgingBucket[];
  /** Kept out of `agingReport` so clients that sum or chart its buckets are unchanged. */
  agingDueNext7Days: DueSoonBucket;
  /**
   * #1610 — distinct student accounts with an open invoice more than 30 days
   * past due, as of `asOf` (today in the school's timezone), over the same
   * filtered invoices the invoice counts use; `scope` echoes the filters
   * applied. Previous dues (opening balances) carry no due date and are not
   * counted; see `previousBalanceAccounts`.
   */
  overdueAccounts: { over30: number; asOf: string; scope: OverdueAccountsScope };
  monthlyCollections: MonthlyCollection[];
  /** #1894 — money in per school day (net of refunds, by payment date) for the month asked for, or the current month; today is the last day. */
  dailyCollections: DailyCollection[];
  /** #1501 — the same school months with billed, paid on those bills, money in and money in by method. */
  months: DashboardMonth[];
  /** #1501 — discounts given on the invoices counted in `totalInvoiced`. */
  discounts: number;
  /** #1501 — absent when there is no previous year with bills by the matching day. */
  lastYearSameDate?: LastYearSameDate;
  recentPayments: Array<{
    id: string;
    amount: number;
    gateway: string;
    status: string;
    receiptNumber?: string;
    paidAt?: string;
    createdAt: string;
    /** The payer's grade, snapshotted on the payment. */
    gradeLevel?: string;
    /** Every student the payment touched, joined with ", "; absent when it could not be resolved. */
    studentName?: string;
    /** Display name of the staff member who took the payment; absent when unknown. */
    createdByName?: string;
  }>;
  recentInvoices: Array<{
    id: string;
    invoiceNumber: string;
    studentName: string;
    grandTotal: number;
    amountDue: number;
    status: string;
    issuedDate: string;
    createdAt: string;
  }>;
}

interface CacheEntry {
  data: DashboardSummary;
  expiresAt: number;
  revision: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000;

/** Max items per entity type to prevent runaway queries */
const MAX_ITEMS = 30_000;

const nothing = <T>() => ({ items: [] as T[], truncated: false });

const OPEN_STATUSES = new Set(['issued', 'partially_paid', 'overdue']);

const roundMoney = (n: number) => Math.round(n * 100) / 100;

const roundMethods = (m: MethodTotals | undefined): MethodTotals => ({
  cash: roundMoney(m?.cash ?? 0), bank: roundMoney(m?.bank ?? 0), cheque: roundMoney(m?.cheque ?? 0), wallet: roundMoney(m?.wallet ?? 0),
});

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    @Optional() private readonly identityClient?: IdentityClientService,
    @Optional() private readonly tenantSettings?: TenantSettingsService,
  ) {}

  async getSummary(
    schoolId: string,
    context: RequestContext,
    filters: DashboardFilters = {},
  ): Promise<DashboardSummary> {
    // FB-0.3(b) — drafts excluded from headline figures unless explicitly
    // opted back in.
    const includeDrafts = filters.excludeDrafts === false;
    filters = await this.resolvePeriod(schoolId, context, filters);
    const openOnly = filters.openOnly === true;
    const bySectionOn = !openOnly && await financeFlagOn('finOwedBySection', context.tenantId).catch(() => false);
    const pageReadsOn = !openOnly && await financeFlagOn('finPageReads', context.tenantId).catch(() => false);
    const feeType = bySectionOn && pageReadsOn ? filters.feeType : undefined;
    const cacheKey = `${context.tenantId}:${schoolId}:${filters.from || ''}:${filters.to || ''}:${filters.academicYear || ''}:${includeDrafts}`
      // #2365: bySection is read with the caller's own academics scope, so one caller's copy is never another's.
      + (bySectionOn ? `:bySection:${context.userId}` : '')
      + (pageReadsOn ? `:pageReads:${feeType ?? ''}` : '')
      + (filters.term ? `:term:${filters.term.termId}` : '')
      + (openOnly ? ':open' : '');

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // Read before the rows, so a write during the reads leaves this copy behind.
    const stamp = await this.dynamoDBClient.writeStamp(client, context.tenantId);
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && cached.revision === stamp?.revision) {
      return cached.data;
    }

    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    // Fetch all invoices, payments, and (FB-5.5) stored-active agreement
    // rows in parallel
    const [invoiceRead, paymentRead, agreementRead, accountRead, timeZone, calendarSystem] = await Promise.all([
      openOnly ? this.fetchOpenAndDraftInvoices(client, gsi1pk) : this.fetchAllEntities<InvoiceEntity>(client, gsi1pk, 'INVOICE'),
      openOnly ? nothing<PaymentEntity>() : this.fetchAllEntities<PaymentEntity>(client, gsi1pk, 'PAYMENT'),
      openOnly ? nothing<BillingAgreementEntity>() : this.fetchActiveAgreements(client, gsi1pk),
      openOnly ? nothing<BillingAccountEntity>() : this.fetchAllEntities<BillingAccountEntity>(client, gsi1pk, 'BILLING_ACCOUNT'),
      this.identityClient?.getTenantTimezone(context).catch(() => null),
      this.calendarSystem(context),
    ]);
    // Day boundaries for aging, the account counts and the months are the school's day.
    const tz = timeZone || 'UTC';
    const todayLocal = localIsoDate(tz);
    const sectionLookup = bySectionOn ? await this.classSections(schoolId, context, filters, todayLocal) : null;
    // Each bill under the name its year has now, so a renamed year keeps its old bills.
    const schoolYears = await this.academicYears(schoolId, context);
    const allInvoices = await nameByCurrentYear(invoiceRead.items, schoolYears, ids => this.dynamoDBClient.batchGetItems<FeeStructureEntity>(
      client, ids.map(id => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.feeStructure(schoolId, id) })),
    )).catch(() => invoiceRead.items);
    const asked = filters.academicYear;
    const askedYear = asked && schoolYears?.find(y => y.yearId === asked || sameYear(y.name, asked))?.name;
    if (askedYear) filters = { ...filters, academicYear: askedYear };
    const allPayments = paymentRead.items;
    const activeAgreementRows = agreementRead.items;
    const truncated = invoiceRead.truncated || paymentRead.truncated || agreementRead.truncated || accountRead.truncated;

    let previousBalanceOutstanding = 0;
    let previousBalanceAccounts = 0;
    for (const account of accountRead.items) {
      if (account.openingBalance == null) continue;
      const remaining = Math.max(0, subMoney(account.openingBalance, account.openingBalanceSettled ?? 0));
      if (remaining > 0) {
        previousBalanceOutstanding += remaining;
        previousBalanceAccounts++;
      }
    }

    // FIN-8.14 (F-14): "invoiced" is keyed on the school's day of issue (the
    // ledger debit's date), not the billing date a draft was created with.
    // Invoices issued before FIN-8.14 carry no `postedDate` and keep theirs.
    const invoicedOn = (inv: InvoiceEntity) => inv.postedDate ?? inv.issuedDate;

    // Apply filters
    const invoices = allInvoices.filter(inv => {
      if (filters.academicYear && inv.academicYear !== filters.academicYear) return false;
      if (filters.from && invoicedOn(inv) < filters.from) return false;
      if (filters.to && invoicedOn(inv) > filters.to + 'T23:59:59.999Z') return false;
      return true;
    });

    const payments = allPayments.filter(pay => {
      if (!filters.from && !filters.to) return true;
      const day = schoolDayOf(pay.paidAt || pay.createdAt, tz);
      if (!day) return false;
      if (filters.from && day < filters.from) return false;
      if (filters.to && day > filters.to) return false;
      return true;
    });

    // Compute invoice aggregates
    const invoicesByStatus: Record<string, number> = {
      draft: 0,
      issued: 0,
      partially_paid: 0,
      paid: 0,
      overdue: 0,
      cancelled: 0,
      written_off: 0,
    };

    let invoicedPaisa = 0;
    let invoiceCollectedPaisa = 0;
    let outstandingPaisa = 0;
    // The students behind `outstanding`, so a count and that amount never cover different people.
    const owingStudents = new Set<string>();
    let overdue = 0;
    let pastDuePartialCount = 0;
    let pastDuePartialAmount = 0;
    let draftCount = 0;
    let draftAmount = 0;
    const draftRuns = new Map<string, DraftRunTally>();
    let agreementInvoiceCount = 0;
    let agreementInvoiceAmount = 0;
    // #1793: agreement coverage on the school's day, like the rest of this method.
    const today = todayLocal;

    // FB-5.5 — lazy-expiry re-check on the stored-active rows: stored
    // status is never trusted alone (epic §3.2); a stale `active` row past
    // effectiveTo must not count as coverage.
    const liveAgreements = activeAgreementRows.filter(
      (a) => a.isActive !== false && a.effectiveFrom <= today && today <= a.effectiveTo,
    );
    const coveredStudentIds = new Set<string>();
    for (const a of liveAgreements) {
      for (const sid of a.studentIds ?? []) coveredStudentIds.add(sid);
    }

    // Grade-level and fee-type breakdowns
    // Amounts in paisa until the output is built.
    const gradeMap = new Map<string, GradeLevelBreakdown>();
    const sectionMap = new Map<string, SectionTally>();
    const lateMap: LateTally = new Map();
    const feeTypeMap = new Map<string, FeeTypeBreakdown>();

    // Aging buckets: current, 1-30, 31-60, 61-90, 90+
    const agingBuckets: AgingBucket[] = [
      { label: 'Current', minDays: 0, maxDays: 0, count: 0, amount: 0, accountCount: 0 },
      { label: '1-30 days', minDays: 1, maxDays: 30, count: 0, amount: 0, accountCount: 0 },
      { label: '31-60 days', minDays: 31, maxDays: 60, count: 0, amount: 0, accountCount: 0 },
      { label: '61-90 days', minDays: 61, maxDays: 90, count: 0, amount: 0, accountCount: 0 },
      { label: '90+ days', minDays: 91, maxDays: null, count: 0, amount: 0, accountCount: 0 },
    ];
    const bucketAccounts = agingBuckets.map(() => new Set<string>());
    const notDue: AgingSubTotal = { count: 0, amount: 0 };
    const notDueFees: NotDueTally = new Map();
    const dueToday: AgingSubTotal = { count: 0, amount: 0 };
    const dueSoon: DueSoonBucket = { from: todayLocal, to: addDays(todayLocal, 6), count: 0, accountCount: 0, amount: 0 };
    const dueSoonAccounts = new Set<string>();

    for (const inv of invoices) {
      // #1502: one bucket per invoice, by effective status. Late is derived
      // from the due date, never from the stored status, which the nightly
      // sweep may not have flipped yet (and never flips for partial payments).
      const effectiveStatus = isOverdueOn(inv, todayLocal) ? 'overdue' : inv.status;
      if (effectiveStatus in invoicesByStatus) {
        invoicesByStatus[effectiveStatus]++;
      }

      const isPastDuePartial = inv.status === 'partially_paid' && inv.dueDate < todayLocal;
      if (isPastDuePartial) {
        pastDuePartialCount++;
        pastDuePartialAmount += inv.amountDue;
      }

      if (inv.status === 'draft') {
        draftCount++;
        draftAmount += inv.grandTotal;
        addDraftRun(draftRuns, inv);
        // FB-0.3(b) — legacy draft-inclusive view: drafts fold into the
        // headline invoiced/outstanding figures only (never overdue, never
        // the breakdowns/aging/monthly, which stay issued-and-later).
        if (includeDrafts) {
          invoicedPaisa += this.paisaOrZero(inv.grandTotal, inv);
          outstandingPaisa += this.paisaOrZero(inv.amountDue, inv);
          if (inv.amountDue > 0) owingStudents.add(inv.studentId);
        }
      }

      // #1794: billed = the shared definition (issued, partially paid, paid, overdue).
      const isActive = isBilled(inv);

      // FB-5.5 — agreement-priced exposure. Respects the SAME draft
      // exclusion as the headline figures: drafts count only under the
      // legacy draft-inclusive view; cancelled/written_off never count.
      if (inv.agreementId && (isActive || (inv.status === 'draft' && includeDrafts))) {
        agreementInvoiceCount++;
        agreementInvoiceAmount += inv.grandTotal;
      }

      // A charge adjustment or applied credit note lowers what is owed with no
      // cash (FIN-5.5): invoiced is the charge net of it, or the collection
      // rate of a credited invoice paid in full would stay below 100%.
      const netCharge = billedChargeOf(inv);

      // Only count issued/active invoices for financial totals
      if (isActive) {
        // #2365: one set of paisa amounts feeds the headline, the grade rows
        // and the section rows, so the three agree to the cent.
        const billedPaisa = this.paisaOrZero(netCharge, inv);
        const paidPaisa = this.paisaOrZero(inv.amountPaid, inv);
        const owedPaisa = inv.status !== 'paid' ? this.paisaOrZero(inv.amountDue, inv) : 0;
        invoicedPaisa += billedPaisa;
        invoiceCollectedPaisa += paidPaisa;
        outstandingPaisa += owedPaisa;
        if (owedPaisa > 0) owingStudents.add(inv.studentId);

        if (isOverdueOn(inv, todayLocal)) {
          overdue += inv.amountDue;
        }

        // S3-T3: Grade-level breakdown
        const grade = inv.gradeLevel || 'Unknown';
        const existing = gradeMap.get(grade) || {
          gradeLevel: grade, invoiceCount: 0, totalInvoiced: 0, totalCollected: 0, outstanding: 0,
        };
        existing.invoiceCount++;
        existing.totalInvoiced += billedPaisa;
        existing.totalCollected += paidPaisa;
        existing.outstanding += owedPaisa;
        gradeMap.set(grade, existing);

        if (sectionLookup) {
          const section = inv.academicYear === sectionLookup.year.name ? sectionLookup.sections.get(inv.studentId) ?? null : null;
          const lines = inv.lineItems ?? [];
          if (!feeType || lines.some((li) => (li.feeType || 'other') === feeType)) {
            const share = (paisa: number) => (feeType ? feeShare(paisa, lines, feeType) : paisa);
            const owed = share(owedPaisa);
            const collected = share(paidPaisa);
            // Billed is built from its parts, so a fee's row balances as the bill does.
            const billed = collected + owed + share(billedPaisa - paidPaisa - owedPaisa);
            addToSection(sectionMap, grade, section, { invoicedPaisa: billed, collectedPaisa: collected, outstandingPaisa: owed });
            if (owed > 0 && inv.dueDate && inv.dueDate.slice(0, 10) < todayLocal) {
              addLate(lateMap, grade, section, { studentId: inv.studentId, studentName: inv.studentName ?? '', paisa: owed });
            }
          }
        }
      }

      // S3-T4: Fee-type breakdown (from line items)
      if (isActive && inv.lineItems) {
        for (const li of inv.lineItems) {
          const feeType = li.feeType || 'other';
          const existing = feeTypeMap.get(feeType) || {
            feeType, invoiceCount: 0, totalAmount: 0, collectedAmount: 0,
          };
          existing.totalAmount += li.total;
          feeTypeMap.set(feeType, existing);
        }
        // Count invoice once per fee type it contains
        const types = new Set(inv.lineItems.map(li => li.feeType || 'other'));
        for (const ft of types) {
          const entry = feeTypeMap.get(ft)!;
          entry.invoiceCount++;
          entry.collectedAmount += paidShareOfLines(inv, inv.lineItems.filter(li => (li.feeType || 'other') === ft));
        }
      }

      // S3-T5: Aging report — only for overdue/unpaid invoices
      if (isOpen(inv) && inv.dueDate) {
        const daysPastDue = daysBetween(inv.dueDate, todayLocal);
        const daysOverdue = Math.max(0, daysPastDue);

        const i = agingBuckets.findIndex(
          (b) => daysOverdue >= b.minDays && (b.maxDays === null || daysOverdue <= b.maxDays),
        );
        if (i >= 0) {
          agingBuckets[i].count++;
          agingBuckets[i].amount += inv.amountDue;
          bucketAccounts[i].add(inv.studentId);
        }
        if (daysPastDue <= 0) {
          const sub = daysPastDue < 0 ? notDue : dueToday;
          sub.count++;
          sub.amount += inv.amountDue;
          if (sub === notDue) addNotDue(notDueFees, this.paisaOrZero(inv.amountDue, inv), inv.lineItems ?? [], inv.dueDate);
        }
        if (daysPastDue <= 0 && daysPastDue > -7) {
          dueSoon.count++;
          dueSoon.amount += inv.amountDue;
          dueSoonAccounts.add(inv.studentId);
        }
      }
    }

    // #1794: collected on bills ÷ billed; null (not 0) when nothing is billed.
    const totalInvoiced = fromPaisa(invoicedPaisa);
    const invoiceCollected = fromPaisa(invoiceCollectedPaisa);
    const outstanding = fromPaisa(outstandingPaisa);
    const collectionRate = collectionRateOf(invoiceCollected, totalInvoiced);

    // Compute payment aggregates by gateway (count and amount per gateway)
    const paymentsByGateway: Record<string, number> = {};
    const paymentsByGatewayAmount: Record<string, number> = {};
    const completedPayments = payments.filter(p => p.status === 'completed');
    // Money in: completed and partially refunded payments, net of completed
    // refunds (a fully refunded payment nets to nothing); voided ones are out.
    const collectedPayments = payments.filter(p => p.status === 'completed' || p.status === 'partially_refunded');
    let collectedPaisa = 0;

    // S3-T6: Monthly collection summary
    const monthlyMap = new Map<string, MonthlyCollection>();
    const monthEntry = (day: string | undefined): MonthlyCollection | undefined => {
      const m = calendarMonthOf(day, calendarSystem);
      if (!m) return undefined;
      const entry = monthlyMap.get(m.month)
        ?? {
          month: m.month, collected: 0, invoiced: 0, paymentCount: 0, paidOnBills: 0,
          byMethod: { cash: 0, bank: 0, cheque: 0, wallet: 0 }, startDate: m.startDate, endDate: m.endDate,
        };
      monthlyMap.set(m.month, entry);
      return entry;
    };

    let previousBalanceCollected = 0;
    for (const pay of completedPayments) {
      for (const app of pay.applications ?? []) {
        if (app.targetType === 'opening_balance') previousBalanceCollected += app.amount;
      }
    }
    for (const pay of collectedPayments) {
      const net = netOfRefunds(pay);
      const gateway = pay.gateway || 'unknown';
      paymentsByGateway[gateway] = (paymentsByGateway[gateway] || 0) + 1;
      paymentsByGatewayAmount[gateway] = (paymentsByGatewayAmount[gateway] || 0) + net;
      collectedPaisa += toPaisa(net);
      const month = monthEntry(schoolDayOf(pay.paidAt || pay.createdAt, tz));
      if (month) {
        month.collected += net;
        month.paymentCount++;
        month.byMethod![methodBucket(pay.gateway)] += net;
      }
    }

    // Fill in monthly invoiced amounts
    let discountsGiven = 0;
    const stillOut = new Map<string, { month: string; bills: number; daysLate: number }>();
    for (const inv of invoices) {
      if (BILLED_STATUSES.has(inv.status) && invoicedOn(inv)) {
        const month = monthEntry(invoicedOn(inv).slice(0, 10));
        if (month) {
          month.invoiced += billedChargeOf(inv);
          month.paidOnBills! += inv.amountPaid;
          if (inv.amountDue > 0) {
            const out = stillOut.get(month.month) ?? { month: month.month, bills: 0, daysLate: 0 };
            out.bills++;
            const due = inv.dueDate?.slice(0, 10);
            if (due && due < todayLocal) out.daysLate = Math.max(out.daysLate, daysBetween(due, todayLocal));
            stillOut.set(month.month, out);
          }
        }
        discountsGiven += inv.discountTotal ?? 0;
      }
    }

    // Recent payments (last 10 completed)
    const recentRows = [...completedPayments]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 10);
    const invoiceById = new Map(allInvoices.map(inv => [inv.invoiceId, inv]));
    const accountByStudent = new Map(accountRead.items.map(a => [a.studentId, a]));
    const resolved = await resolvePaymentTargets(recentRows, {
      getInvoices: async (ids) => ids.flatMap(id => invoiceById.get(id) ?? []),
      getAccounts: async (ids) => ids.flatMap(id => accountByStudent.get(id) ?? []),
    }).catch(() => ({ targets: recentRows.map(() => undefined) }));
    const names = await this.displayNames(recentRows.map(p => p.paidBy ?? p.createdBy), context);
    const recentPayments = recentRows
      .map((p, i) => ({
        id: p.paymentId,
        amount: p.amount,
        gateway: p.gateway || 'unknown',
        status: p.status,
        receiptNumber: p.receiptNumber || undefined,
        paidAt: p.paidAt || undefined,
        createdAt: p.createdAt,
        ...(p.gradeLevel && { gradeLevel: p.gradeLevel }),
        ...(resolved.targets[i] && targetSummary(resolved.targets[i]!).studentName
          ? { studentName: targetSummary(resolved.targets[i]!).studentName }
          : {}),
        ...(names.get(p.paidBy ?? p.createdBy) ? { createdByName: names.get(p.paidBy ?? p.createdBy) } : {}),
      }));

    // Recent invoices (last 10 by creation date)
    const recentInvoices = [...invoices]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 10)
      .map(inv => ({
        id: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        studentName: inv.studentName || '',
        grandTotal: inv.grandTotal,
        amountDue: inv.amountDue,
        status: inv.status,
        issuedDate: inv.issuedDate,
        createdAt: inv.createdAt,
      }));

    // Round monetary values in breakdowns

    // W1C-2.3 (#1552 Phase 1) — today's collections in the tenant's timezone
    // (NOW-state, independent of from/to range filters). Includes completed and
    // partially_refunded payments net of refundedAmount.
    const cashTodayByMethod: Record<string, number> = {};
    let cashTodayTotal = 0;
    let cashTodayCount = 0;
    let cashTodayLastAt: string | null = null;
    let cashTodayFirstAt: string | null = null;
    for (const pay of allPayments) {
      if (pay.status !== 'completed' && pay.status !== 'partially_refunded') continue;
      const ts = pay.paidAt || pay.createdAt;
      if (!ts) continue;
      if (schoolDayOf(ts, tz) !== todayLocal) continue;
      const refunded = (pay.refunds ?? [])
        .filter(r => r.status === 'completed')
        .reduce((sum, r) => sum + r.amount, 0);
      const net = Math.max(0, subMoney(pay.amount, refunded));
      const method = pay.gateway || 'unknown';
      cashTodayTotal += net;
      cashTodayCount += 1;
      cashTodayByMethod[method] = roundMoney((cashTodayByMethod[method] || 0) + net);
      if (!cashTodayLastAt || ts > cashTodayLastAt) cashTodayLastAt = ts;
      if (!cashTodayFirstAt || ts < cashTodayFirstAt) cashTodayFirstAt = ts;
    }

    const period = filters.month && filters.from && filters.to
      ? { startDate: filters.from, endDate: filters.to }
      : calendarMonthOf(todayLocal, calendarSystem);
    const daily = period
      ? dailyCollections(
          allPayments
            .filter((p) => p.status === 'completed' || p.status === 'partially_refunded')
            .flatMap((p) => {
              const day = schoolDayOf(p.paidAt || p.createdAt, tz);
              return day ? [{ day, amount: netOfRefunds(p), method: methodBucket(p.gateway) }] : [];
            }),
          period.startDate,
          period.endDate,
          todayLocal,
        )
      : [];

    const years = await this.academicYears(schoolId, context);
    const lastYear = years
      ? lastYearSameDate({
          years,
          academicYearId: filters.academicYearId,
          today: todayLocal,
          invoices: allInvoices,
          payments: allPayments,
          dayOf: (value) => schoolDayOf(value, tz),
        })
      : null;

    const summary: DashboardSummary = {
      totalInvoiced: roundMoney(totalInvoiced),
      totalCollected: fromPaisa(collectedPaisa),
      collectedPaymentCount: collectedPayments.length,
      previousBalanceCollected: roundMoney(previousBalanceCollected),
      outstanding: roundMoney(outstanding),
      outstandingSource: 'invoices',
      studentsOwing: owingStudents.size,
      previousBalanceOutstanding: roundMoney(previousBalanceOutstanding),
      previousBalanceAccounts,
      truncated,
      overdue: roundMoney(overdue),
      collectionRate,
      collectedOnBills: invoiceCollected,
      invoicesByStatus,
      pastDuePartiallyPaid: {
        count: pastDuePartialCount,
        amount: roundMoney(pastDuePartialAmount),
      },
      draftTotals: { count: draftCount, amount: roundMoney(draftAmount), byRun: sortDraftRuns(draftRuns) },
      ...(payments.some(p => p.clearance) ? { chequesNotCleared: chequesNotCleared(collectedPayments) } : {}),
      agreementCoverage: {
        studentsCovered: coveredStudentIds.size,
        activeAgreements: liveAgreements.length,
        invoicedViaAgreement: {
          count: agreementInvoiceCount,
          amount: roundMoney(agreementInvoiceAmount),
        },
      },
      cashToday: {
        date: todayLocal,
        total: roundMoney(cashTodayTotal),
        paymentCount: cashTodayCount,
        byMethod: cashTodayByMethod,
        lastPaymentAt: cashTodayLastAt,
        ...(pageReadsOn ? { firstPaymentAt: cashTodayFirstAt } : {}),
      },
      ...(pageReadsOn ? { notDueByFee: notDueRows(notDueFees) } : {}),
      paymentsByGateway,
      paymentsByGatewayAmount: Object.fromEntries(
        Object.entries(paymentsByGatewayAmount).map(([gateway, amount]) => [gateway, roundMoney(amount)]),
      ),
      byGradeLevel: [...gradeMap.values()]
        .map(g => ({
          ...g,
          totalInvoiced: fromPaisa(g.totalInvoiced),
          totalCollected: fromPaisa(g.totalCollected),
          outstanding: fromPaisa(g.outstanding),
        }))
        .sort((a, b) => a.gradeLevel.localeCompare(b.gradeLevel)),
      ...(sectionLookup ? {
        bySection: sectionRows(sectionMap),
        lateBySection: lateRows(lateMap),
        ...(feeType ? { bySectionFeeType: feeType } : {}),
        bySectionYear: { academicYearId: sectionLookup.year.yearId, academicYear: sectionLookup.year.name },
      } : {}),
      byFeeType: [...feeTypeMap.values()]
        .map(f => ({
          ...f,
          totalAmount: roundMoney(f.totalAmount),
          collectedAmount: roundMoney(f.collectedAmount),
        }))
        .sort((a, b) => b.totalAmount - a.totalAmount),
      agingReport: agingBuckets.map((b, i) => ({
        ...b,
        amount: roundMoney(b.amount),
        accountCount: bucketAccounts[i].size,
        ...(i === 0 && {
          notDue: { count: notDue.count, amount: roundMoney(notDue.amount) },
          dueToday: { count: dueToday.count, amount: roundMoney(dueToday.amount) },
        }),
      })),
      agingDueNext7Days: { ...dueSoon, amount: roundMoney(dueSoon.amount), accountCount: dueSoonAccounts.size },
      overdueAccounts: {
        over30: overdueAccounts30(invoices, todayLocal),
        asOf: todayLocal,
        scope: {
          ...(filters.academicYear && { academicYear: filters.academicYear }),
          ...(filters.from && { from: filters.from }),
          ...(filters.to && { to: filters.to }),
        },
      },
      monthlyCollections: [...monthlyMap.values()]
        .map(({ paidOnBills: _paid, byMethod: _methods, ...m }) => ({
          ...m,
          collected: roundMoney(m.collected),
          invoiced: roundMoney(m.invoiced),
        }))
        .sort((a, b) => a.month.localeCompare(b.month)),
      dailyCollections: daily,
      months: [...monthlyMap.values()]
        .sort((a, b) => a.month.localeCompare(b.month))
        .map((m): DashboardMonth => ({
          month: m.month,
          startDate: m.startDate,
          endDate: m.endDate,
          billed: roundMoney(m.invoiced),
          paidOnBills: roundMoney(m.paidOnBills ?? 0),
          moneyIn: roundMoney(m.collected),
          payments: m.paymentCount,
          byMethod: roundMethods(m.byMethod),
        })),
      stillOutByMonth: [...stillOut.values()].sort((a, b) => a.month.localeCompare(b.month)),
      discounts: roundMoney(discountsGiven),
      ...(lastYear ? { lastYearSameDate: lastYear } : {}),
      ...(filters.term ? { term: filters.term } : {}),
      recentPayments,
      recentInvoices,
    };

    if (stamp && Date.now() - stamp.busyUntil > WRITE_SETTLE_MS) {
      this.cache.set(cacheKey, { data: summary, expiresAt: Date.now() + CACHE_TTL_MS, revision: stamp.revision });
    }

    return summary;
  }

  /**
   * The late and draft figures, from the open and draft bills alone. Figures
   * that need paid bills or payments are left out, never returned as zero.
   */
  async getOpenFigures(schoolId: string, context: RequestContext, filters: DashboardFilters = {}): Promise<OpenFigures> {
    const s = await this.getSummary(schoolId, context, { ...filters, openOnly: true });
    const { draft, issued, partially_paid, overdue } = s.invoicesByStatus;
    return {
      figures: 'open',
      overdue: s.overdue,
      invoicesByStatus: { draft, issued, partially_paid, overdue },
      pastDuePartiallyPaid: s.pastDuePartiallyPaid,
      draftTotals: s.draftTotals,
      overdueAccounts: s.overdueAccounts,
      truncated: s.truncated,
    };
  }

  /** The bills that are still owed or not yet sent: the key follows every status change. */
  private async fetchOpenAndDraftInvoices(client: any, gsi1pk: string): Promise<{ items: InvoiceEntity[]; truncated: boolean }> {
    const reads = await Promise.all(['draft', 'issued', 'partially_paid', 'overdue']
      .map((status) => this.fetchAllEntities<InvoiceEntity>(client, gsi1pk, `INVOICE#${status}#`)));
    return { items: reads.flatMap((r) => r.items), truncated: reads.some((r) => r.truncated) };
  }

  /**
   * `month` and `academicYearId` turned into the date range and year label the
   * rest of the summary filters on. An unknown year is a 400; a malformed month too.
   */
  private async resolvePeriod(schoolId: string, context: RequestContext, filters: DashboardFilters): Promise<DashboardFilters> {
    const termId = filters.termId && (await financeFlagOn('finPageReads', context.tenantId).catch(() => false)) ? filters.termId : undefined;
    if (termId && (!filters.academicYearId || filters.month || filters.from || filters.to)) {
      throw new BadRequestException({ code: 'INVALID_TERM', message: 'termId goes with academicYearId, and without month, from or to' });
    }
    if (!filters.month && !filters.academicYearId) return filters;
    const out: DashboardFilters = { ...filters };
    if (filters.month) {
      const calendarSystem = await this.calendarSystem(context);
      const m = /^(\d{4})-(\d{2})$/.exec(filters.month);
      let first: string | undefined;
      try {
        first = m ? (calendarSystem === 'bikram_sambat' ? bsToGregorian(+m[1], +m[2], 1) : `${filters.month}-01`) : undefined;
      } catch {
        first = undefined;
      }
      const month = calendarMonthOf(first, calendarSystem);
      if (!month) {
        throw new BadRequestException({ code: 'INVALID_MONTH', message: 'month must be a school month as YYYY-MM' });
      }
      out.from = month.startDate;
      out.to = month.endDate;
    }
    if (filters.academicYearId) {
      const years = await this.identityClient?.getAcademicYears(schoolId, context);
      const year = years?.find((y) => y.yearId === filters.academicYearId);
      if (!year) {
        throw new BadRequestException({ code: 'ACADEMIC_YEAR_NOT_FOUND', message: `Academic year ${filters.academicYearId} not found for this school` });
      }
      out.academicYear = year.name;
      if (termId) {
        const terms = await this.identityClient!.getTermsForYear(schoolId, year.yearId, context);
        if (!terms) {
          throw new ServiceUnavailableException({ code: 'TERMS_UNAVAILABLE', message: 'The school terms cannot be read just now' });
        }
        const term = terms.find((t) => t.termId === termId);
        if (!term) {
          throw new BadRequestException({ code: 'TERM_NOT_FOUND', message: `Term ${termId} not found in this academic year` });
        }
        out.from = term.startDate.slice(0, 10);
        out.to = term.endDate.slice(0, 10);
        out.term = { termId, name: term.name, startDate: out.from, endDate: out.to };
      } else if (!filters.month) {
        out.from = filters.from ?? year.startDate?.slice(0, 10);
        out.to = filters.to ?? year.endDate?.slice(0, 10);
      }
    }
    return out;
  }

  /** One bad stored amount counts as 0 and is logged; it never fails the whole summary. */
  private paisaOrZero(value: number | undefined, inv: InvoiceEntity): number {
    if (value === undefined || value === null) return 0;
    if (Number.isFinite(value)) return toPaisa(value);
    this.logger.warn({ action: 'dashboard.non_finite_amount', invoiceId: inv.invoiceId });
    return 0;
  }

  /**
   * #2365 — the class sections `bySection` uses: those of the year asked
   * (`academicYearId`, else the `academicYear` label), else the year holding
   * today. Null, and `bySection` left out, when no year resolves or the
   * sections cannot be read whole.
   */
  private async classSections(
    schoolId: string,
    context: RequestContext,
    filters: DashboardFilters,
    today: string,
  ): Promise<{ year: AcademicYearRow; sections: Map<string, string> } | null> {
    const years = await this.academicYears(schoolId, context);
    const year = filters.academicYearId
      ? years?.find((y) => y.yearId === filters.academicYearId)
      : filters.academicYear
        ? years?.find((y) => y.name === filters.academicYear)
        : years?.find((y) => !!y.startDate && !!y.endDate && y.startDate.slice(0, 10) <= today && today <= y.endDate.slice(0, 10));
    if (!year || !this.identityClient) return null;
    const sections = await this.identityClient.getStudentClassSections(schoolId, year.yearId, context).catch(() => null);
    return sections ? { year, sections } : null;
  }

  /** The school's academic years, or null when they cannot be read: the comparison is left out, never the summary. */
  private async academicYears(schoolId: string, context: RequestContext): Promise<AcademicYearRow[] | null> {
    try {
      return (await this.identityClient?.getAcademicYears(schoolId, context)) ?? null;
    } catch {
      return null;
    }
  }

  private async displayNames(userIds: Array<string | null | undefined>, context: RequestContext): Promise<Map<string, string>> {
    const ids = [...new Set(userIds.filter((id): id is string => !!id))];
    const out = new Map<string, string>();
    if (!this.identityClient) return out;
    const identity = this.identityClient;
    await Promise.all(ids.map(async id => {
      const name = await identity.getUserDisplayName(id, context).catch(() => null);
      if (name?.trim()) out.set(id, name.trim());
    }));
    return out;
  }

  private async calendarSystem(context: RequestContext): Promise<CalendarSystem> {
    return (await this.tenantSettings?.getCalendarSystem(context).catch(() => null)) ?? 'gregorian';
  }

  /**
   * EPIC-FB FB-5.5 — stored-active agreement rows for the coverage tile.
   *
   * Query choice (cheapest correct): ONE school-scoped GSI1 query on the
   * `AGREEMENT#active#` sk prefix. Agreement rows are the only match —
   * member-pointer rows carry no GSI1 keys — and each row already carries
   * the `studentIds[]` snapshot, so distinct-students-covered derives with
   * zero further queries (the pointer-based alternative costs one GSI2
   * query per student for the same answer). Caller re-verifies dates
   * (lazy expiry) before counting.
   *
   * Best-effort: any failure returns [] (WARN) — a coverage tile must
   * never take the dashboard down.
   */
  private async fetchActiveAgreements(
    client: any,
    gsi1pk: string,
  ): Promise<{ items: BillingAgreementEntity[]; truncated: boolean }> {
    try {
      return await this.fetchAllEntities<BillingAgreementEntity>(
        client,
        gsi1pk,
        'AGREEMENT#active#',
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `fetchActiveAgreements failed: ${message.slice(0, 200)} — agreementCoverage reports zeros`,
      );
      return { items: [], truncated: false };
    }
  }

  private async fetchAllEntities<T>(
    client: any,
    gsi1pk: string,
    entityPrefix: string,
  ): Promise<{ items: T[]; truncated: boolean }> {
    const allItems: T[] = [];
    let lastKey: Record<string, any> | undefined;

    do {
      const result = await this.dynamoDBClient.queryGSI<T>(
        client,
        'GSI1',
        gsi1pk,
        entityPrefix,
        'begins_with',
        undefined,
        undefined,
        undefined,
        500, // Page size
        false,
        lastKey,
      );

      allItems.push(...result.items);

      if (allItems.length >= MAX_ITEMS && result.lastEvaluatedKey) {
        this.logger.warn(`Hit ${MAX_ITEMS} item limit for ${entityPrefix} aggregation — summary marked truncated`);
        return { items: allItems, truncated: true };
      }

      // Hotfix 2026-05-24 — DDB client wrapper base64-encodes
      // LastEvaluatedKey (see finance/.../dynamodb-client.service.ts:144
      // + pagination.dto.ts:23 contract). Direct JSON.parse on the
      // encoded string throws SyntaxError when pagination actually
      // fires. Match the decode pattern every other service uses
      // (academics/students.service.ts, identity/users.service.ts, etc.).
      lastKey = result.lastEvaluatedKey
        ? JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString())
        : undefined;
    } while (lastKey);

    return { items: allItems, truncated: false };
  }
}

/** A payment's amount less its completed refunds, never below zero. */
function netOfRefunds(pay: PaymentEntity): number {
  const refunded = (pay.refunds ?? []).reduce((sum, r) => (r.status === 'completed' ? sum + toPaisa(r.amount) : sum), 0);
  return fromPaisa(Math.max(0, toPaisa(pay.amount) - refunded));
}

/** The school-local day of a stored date or timestamp; undefined when it is not a date. */
function schoolDayOf(value: string | undefined, timeZone: string): string | undefined {
  if (!value) return undefined;
  if (value.length === 10) return value;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? undefined : localIsoDate(timeZone, at);
}

/**
 * #1610 — distinct student accounts (one per student per school) with an
 * open invoice that still owes money and fell due more than 30 school days
 * before `today`.
 */
export function overdueAccounts30(invoices: InvoiceEntity[], today: string): number {
  const accounts = new Set<string>();
  for (const inv of invoices) {
    if (OPEN_STATUSES.has(inv.status) && inv.amountDue > 0 && inv.dueDate && daysBetween(inv.dueDate, today) > 30) {
      accounts.add(inv.studentId);
    }
  }
  return accounts.size;
}
