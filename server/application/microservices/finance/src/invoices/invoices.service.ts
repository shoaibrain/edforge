import { bsToGregorian, csvCell } from '@aibrains/shared-types';
import { amountsFor, billedOnce, priceVaryingFees } from '../common/utils/varying-fees';
import { financeSwitchOn } from '../common/flags/finance-flags';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import {
  InternalServerErrorException,
  Injectable,
  Optional,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { v4 as uuid, v5 as uuidv5 } from 'uuid';
import { AuditLoggerService, AuditAction } from '@app/logger';
import { DynamoDBClientService, WRITE_SETTLE_MS } from '../common/services/dynamodb-client.service';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { FinanceAuditService } from '../common/services/finance-audit.service';
import { IdentityClientService, proRateLookupUnavailable } from '../common/services/identity-client.service';
import { PdfLogoOptimizerService } from '../common/services/pdf-logo-optimizer.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { SequenceService } from '../common/services/sequence.service';
import { FeeStructuresService } from '../fee-structures/fee-structures.service';
import { billDateOf, withPriceOn } from '../fee-structures/price-schedule';
import {
  feeRestrictsEnrollmentType,
  isOptInFee,
  partitionFeesForStudent,
  toFeeEnrollmentType,
  type FeeNotApplicableReason,
} from '../fee-structures/fee-applicability';
import { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import { feeFamilyOf, type FeeFamilies } from '../fee-structures/fee-families';
import { findUnbilledChildren, type UnbilledChild } from './unbilled-report';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { buildPaymentForecast, type ForecastPayment, type PaymentForecast } from './payment-forecast';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import {
  AdjustmentIdempotencySentinel,
  InvoiceEntity,
  InvoiceLineItemData,
  createAdjustmentIdempotencySentinel,
  createInvoiceEntity,
} from '../common/entities/invoice.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor, encodeCursor } from '../common/entities/base.entity';
import { invoiceEntityToDto } from '../common/mappers/invoice.mapper';
import { clampLimit, encodeKey, gsiItemKey, matchesSearch, searchTerm, localIsoDate } from '@app/common-utils';
import {
  decodeWalk, matchStudents, numberSearch, resumeAt, searchableStudents, SEARCH_STUDENTS_PER_REQUEST, walkSubjects,
} from '../common/search/finance-search';
import { FinanceErrors } from '../common/errors/finance-errors';
import { assertStudentConfirmedInSchool, isStudentAtSchool } from '../common/utils/student-school';
import { schoolToday } from '../common/utils/school-today';
import { billingPeriodKeyOf, billsPeriod, claimPeriodKeyOf, normaliseBillingPeriod, type PeriodRangeOf } from '../common/utils/billing-period';
import { assertFeesBillable, assertPeriodForPeriodicFees, sameYear } from '../fee-structures/fee-billable';
import { readBilledMonths } from '../common/services/billed-months';
import { assertMonthlyFeesBilled } from '../common/utils/billed-months';
import { dueDateFromFees } from '../common/utils/due-date.util';
import { addMoney, cmpMoney, fromPaisa, round2 as roundMoney, subMoney, sumMoney, toPaisa } from '../common/utils/money';
import { requestHash } from '../common/utils/request-hash';
import { invoiceAmountCredited, invoiceAmountDue, settledStatus } from '../common/utils/invoice-amounts';
import { reverseCounterDiscount, type CounterDiscountPlan } from './counter-discount';
import { needsProRate, periodRangeOf, planProRate, type ProRateDiscount, type ProRatePlan, type ProRateRefusal, type ProRateTerm, type ProRateYear } from '../common/services/pro-rate.service';
import {
  AgreementResolverService,
  AgreementResolutionMemo,
} from '../agreements/agreement-resolver.service';
import {
  SiblingCountResolver,
  SiblingCountMemo,
} from '../discount-rules/sibling-count.resolver';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import type { DiscountRuleEntity } from '../common/entities/discount-rule.entity';
import type { BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import {
  agreementTermsHash,
  agreementTermsVersionOf,
  createAgreementAuditEntity,
  createAgreementTermLockEntity,
} from '../common/entities/billing-agreement.entity';
import type {
  Invoice,
  CreateChargeAdjustmentDto,
  GenerateInvoiceDto,
  InvoiceAdjustment,
  UpdateInvoiceDto,
  AdHocFeeType,
  BillableFeesResponse,
  BulkGenerateError,
  BulkGenerateSyncResult,
  BulkPreviewStudentDetail,
  BulkPreviewTotals,
  BulkSkippedStudent,
  CustomLineItem,
  FeeEnrollmentType,
  InvoiceBlocker,
  InvoiceNotice,
  InvoicePreviewLine,
  InvoiceStatus,
  InvoicePreviewResponse,
  InvoiceTotalsMonthBy,
  InvoiceTotalsResponse,
  InvoicesDueResponse,
} from '@aibrains/shared-types';
import { assertConcessionApprover } from '../common/utils/concession-approver';
import { actDirectly, moneyRulesOn } from '../common/utils/money-approval';
import { renderInvoiceToPdfBuffer } from './invoice-pdf.renderer';
import { PaperCheckService, type MoneyPaper } from '../common/services/paper-check.service';
import { nameByCurrentYear } from '../common/utils/year-names';
import { calendarMonthOf, summarizeInvoiceTotals } from './invoice-totals';
import {
  compareSortKeys, decodeSortCursor, encodeSortCursor, invoiceSortKey, rowsAfter,
  type InvoiceSort, type SortedRow,
} from './invoice-sort';
import { feeRuleFromCatalog, findBilledTwice } from './billed-twice';
import { draftRunDuplicates, type DraftDuplicatesSummary } from './draft-duplicates';
import { addDays, schoolDayOfStored } from '../common/utils/school-days';
import { agreementBlockedSkip, periodClaimSkip, proRateRefusalSkip, studentNotInSchoolSkip, type BulkPreviewDuplicate } from './bulk-generate-result';
import { withConcurrencyLimit } from '../bulk-ops/util/concurrency-limit';
import { FeeAssignmentResolver, NO_ASSIGNED_FEES, type FeeAssignmentMemo } from '../fee-assignments/fee-assignment.resolver';
import { isStayProRatedFee, settleStays, type StaySettlement } from '../fee-assignments/hostel-stay-billing';
import type { DayRange } from '../fee-assignments/hostel-stay-share';
import { financeFlagOn } from '../common/flags/finance-flags';
import type {
  InvoiceTemplateConfig,
  Archetype as PdfArchetype,
} from '@aibrains/pdf-renderer';

/**
 * Derive a BCP-47 locale string from a template's `labelLanguages` tuple.
 * Defensive against drift at the JSON boundary — `templateConfig` comes
 * from identity as `Record<string, unknown>` and the cast above only buys
 * static-type safety, not runtime-shape safety. A malformed editor save
 * (future C.2.x) or shape drift would otherwise crash every PDF request
 * with a `Cannot read properties of undefined (reading '0')` 500.
 *
 * Rules:
 *   - Non-array OR empty → `'en-US'` (safest fallback; matches GENERIC
 *     descriptor default and the V1 formatCurrency locale for NPR).
 *   - Primary language `'ne'` → `'ne-NP'` (Nepal locale formats numbers
 *     in south-asian grouping when paired with `template.numberFormat`).
 *   - Otherwise → `'en-US'`.
 */
function resolvePrimaryLocale(labelLanguages: unknown): string {
  if (!Array.isArray(labelLanguages) || labelLanguages.length === 0) {
    return 'en-US';
  }
  return labelLanguages[0] === 'ne' ? 'ne-NP' : 'en-US';
}

/**
 * EPIC-FB FB-3.3 — the agreement pricing decision for one student on one
 * billing date, computed by `planAgreementPricing` and consumed by the
 * line-item build in `generate()` / `generateForBulkWorker()`. `null`
 * everywhere means "standard path, byte-identical output" (golden spec).
 */
interface AgreementPricingPlan {
  agreementId: string;
  agreementVersion: number;
  /**
   * Round-3 fix A — version-chain id (`versionParentId || agreementId` of
   * the RESOLVED agreement). Stamped on the invoice entity so the per-term
   * guard blocks across FB-3.6 versions (each version is a NEW agreementId
   * in the same chain).
   */
  agreementChainId: string;
  /**
   * BH-1.1 (epic §3.6 R11) — the RESOLVED agreement's `effectiveTo`
   * (AD ISO YYYY-MM-DD). Threaded out so the write path can compute the
   * per-term lock's DDB TTL (`agreementLockTtl(effectiveTo)`) without
   * re-hydrating the agreement.
   */
  agreementEffectiveTo: string;
  /** The resolved row's status and `pricesUntil` (#1489), checked again when the invoice commits. */
  agreementStatus: string;
  agreementPricesUntil?: string;
  /** Requested fee structures with feeType ∈ coveredFeeTypes — produce NO standard lines. */
  suppressedFeeStructureIds: string[];
  /** The covered feeTypes actually present in the request (partition result). */
  coveredFeeTypes: string[];
  /** Replacement lines (fixed_total allocation OR per_student matching lines). */
  agreementLines: InvoiceLineItemData[];
  /** FIN-AG.5 — the term-lock suffix: `undefined` (whole term) for fixed_total, the fee types for per_student. */
  lockFeeTypes?: string[];
  /**
   * The agreementId on a pre-Wave-2 chain-wide term lock held by a live
   * per_student invoice of this chain. That lock covers only the fee types
   * its invoice priced, which the read guard already drops, so the write
   * tolerates it instead of refusing every later covered fee type.
   */
  legacyChainLockAgreementId?: string;
  /**
   * fixed_total only: every fee type the agreement covers. Its one line
   * prices them all, so another chain's invoice that replaced any of them
   * this term refuses it, not just a requested one.
   */
  wholeTermFeeTypes?: string[];
  /** FIN-AG.9 — pinned on the invoice. */
  provenance: {
    agreementTermsVersion: number;
    agreementTermsHash: string;
    agreementApprovedBy?: string;
    agreementApprovedAt?: string;
  };
}

/**
 * FIN-AG.5 — requested covered fees the agreement chain already priced this
 * term. They are dropped from the invoice (never billed again, never billed
 * at catalog), with an ALREADY_PRICED_BY_AGREEMENT notice.
 */
interface AgreementAlreadyPriced {
  agreementId: string;
  feeStructureIds: string[];
  coveredFeeTypes: string[];
  invoiceId: string;
  invoiceNumber: string;
}

/** One bulk-issue request carries at most this many invoices (#2261 validates the body shape). */
export const BULK_ISSUE_MAX_INVOICES = 100;
/** #2361 — a run's draft read stops after this many GSI14 pages of 500, and its student reads after this many students. */
export const DRAFT_DUPLICATES_MAX_PAGES = 20;
export const DRAFT_DUPLICATES_MAX_STUDENTS = 1000;

export type DraftDuplicatesResponse = DraftDuplicatesSummary & {
  schoolId: string;
  gradeLevel: string;
  billingPeriod: string;
  draftCount: number;
  familiesKnown: boolean;
  truncated: boolean;
};

const TRANSACTION_CONFLICT_ATTEMPTS = 3;

/** A cancelled transaction whose every failed item is a TransactionConflict (nothing was written). */
function onlyTransactionConflicts(error: { name?: string; CancellationReasons?: Array<{ Code?: string }> } | undefined): boolean {
  if (error?.name !== 'TransactionCanceledException') return false;
  const failed = (error.CancellationReasons ?? []).filter((r) => r?.Code && r.Code !== 'None');
  return failed.length > 0 && failed.every((r) => r.Code === 'TransactionConflict');
}

interface AgreementDecision {
  plan: AgreementPricingPlan | null;
  bypass: AgreementBypassMarker | null;
  alreadyPriced: AgreementAlreadyPriced | null;
}

/**
 * EPIC-FB BH-1.2/1.3 — marker returned by `planAgreementPricing` when the
 * operator bypassed an ACTIVE agreement (`overrideAgreement: true`). The
 * invoice is standard-priced (no agreement fields), so the queryable
 * `AGREEMENT_BYPASSED` audit row (FinanceAuditService) can only be written
 * AFTER the invoice entity exists (it needs the real `invoiceId`). The plan
 * hook therefore threads this marker back to `generate()` /
 * `generateForBulkWorker()`, which emit the queryable row post-persist. The
 * immediate CloudWatch `AuditLoggerService.log` still fires inside the hook.
 */
export interface AgreementBypassMarker {
  bypassed: true;
  agreementId: string;
  /** FIN-AG.12 — where the `overridden` audit row is keyed, and the terms it bypassed. */
  agreementChainId: string;
  agreementTermsHash: string;
  agreementTermsVersion?: number;
  agreementTitle?: string;
  requestedFeeStructureIds: string[];
  overrideReason?: string;
}


/** Statuses that end an invoice's financial life for the duplicate-billing guard. */
/**
 * Fixed namespace for deriving an ad-hoc line's synthetic `feeStructureId`.
 *
 * Ad-hoc lines resolve to no fee structure, so the id is synthetic either way
 * — but it used to be `uuid()`, freshly random per line. That made the SAME
 * ad-hoc charge unrecognisable across invoices, so the duplicate guard could
 * never see that "Lost library book — 500" had already been billed this
 * period. Deriving it from (feeType, name) makes identical charges share an
 * id, which is what lets the guard compare them.
 */
const AD_HOC_LINE_NAMESPACE = '9f3a1c54-2b7e-4d16-9c8a-7e5b2d4f6a81';

/**
 * Descriptions that name a RECEIVABLE rather than a sale.
 *
 * An invoice line credits revenue and debits receivables. A previous balance
 * is already in receivables, so billing it again credits revenue twice for one
 * economic event — it overstates the period's income. An issued invoice
 * states the balance brought forward on its own (a snapshot printed under the
 * totals, never a line), and the statement of account gives the history.
 *
 * This is a heuristic and it is bypassable ("P. dues", a misspelling). It is
 * here to TEACH at the moment of the mistake, naming the right document; the
 * structural protection is `adHocFeeTypeEnum`, which gives an ad-hoc line no
 * receivable type to declare in the first place.
 */
const RECEIVABLE_LINE_PATTERNS: RegExp[] = [
  /\barrears?\b/i,
  /\bprevious\s+(dues?|balance|month|invoice)/i,
  /\bpast\s+due/i,
  /\bcarr(y|ied)[\s-]*forward/i,
  /\bbrought\s+forward/i,
  /\bb\/f\b/i,
  /\bold\s+dues?\b/i,
  /\boutstanding\s+(dues?|balance|amount)/i,
  /\bopening\s+balance/i,
  /\bunpaid\s+(dues?|balance|invoice)/i,
  // Nepali: बक्यौता is the standard term for arrears; पुरानो/अघिल्लो + बाँकी/रकम
  // is how an operator would write "old/previous outstanding".
  /बक्यौता/,
  /(पुरानो|अघिल्लो)\s*(बाँकी|रकम|महिना)/,
];

/** Lowercased, whitespace-collapsed — so "Lost  Book" and "lost book" match. */
function normalizeLineName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Stable synthetic id for an ad-hoc line: identical charges share it. */
export function adHocLineId(feeType: string, name: string): string {
  return uuidv5(`${feeType}|${normalizeLineName(name)}`, AD_HOC_LINE_NAMESPACE);
}

const AGREEMENT_GUARD_DEAD_STATUSES = new Set(['cancelled', 'written_off']);

/**
 * Statuses an invoice can only hold after `issue()` posted its debit to the
 * ledger. A cancel out of one of these must reverse the receivable; a cancel
 * out of `draft` must not (no debit was ever posted).
 */
const LEDGER_POSTED_STATUSES = new Set(['issued', 'partially_paid', 'overdue']);

/** Attempts at the issuing transaction when the student's account keeps moving. */
const ISSUE_MAX_ATTEMPTS = 5;

// Review F2 — per-student GSI2 invoice scans paginate to exhaustion with
// this page size and a hard safety cap (2,500 rows) before aborting to
// manual review.
/** A searched student's invoices, read whole (newest first) so a cursor can count into them. */
const SEARCH_STUDENT_INVOICE_PAGE = 200;
const SEARCH_STUDENT_INVOICE_MAX_PAGES = 10;
const GSI2_INVOICE_SCAN_PAGE_SIZE = 100;
const GSI2_INVOICE_SCAN_MAX_PAGES = 25;


/**
 * EPIC-FB FB-5.2 — per-request/per-job memo for the sibling discount
 * evaluator (caller-owned, same pattern as `AgreementResolutionMemo`):
 * one rule-list fetch per (tenant, school) and one family resolution per
 * (tenant, school, student) per run. Create via
 * `createSiblingDiscountMemo()` at job start; drop when the run ends.
 */
export interface SiblingDiscountMemo {
  /** `{tenantId}#{schoolId}` → active sibling rules. Successes only — a fetch failure is retried next call. */
  rules: Map<string, DiscountRuleEntity[]>;
  counts: SiblingCountMemo;
  /**
   * BH-1.4 — `{tenantId}#{schoolId}#{ayLabel}` → the DEFINITIVE AY resolution
   * outcome (`resolved` | `not_found`). ONLY definitive outcomes are memoized
   * (identity responded, so re-asking within the run yields the same answer);
   * the `unavailable` (transient) outcome is deliberately NOT stored so one
   * identity blip can't disable AY scoping for the rest of a bulk run.
   */
  academicYearIds: Map<string, AcademicYearResolution>;
}

/**
 * BH-1.4 — 3-state result of resolving a generation AY *label* to the
 * rule-pinned `academicYearId`. Distinguishes a DEFINITIVE no-match
 * (`not_found` — identity responded, no year matches: year-pinned rules must
 * NOT apply) from a TRANSIENT outage (`unavailable` — degrade to unscoped,
 * retry next invoice). Conflating the two reopened the BH-1.4 money bug (a
 * stale prior-year rule applying on a definitive no-match).
 */
export type AcademicYearResolution =
  | { kind: 'resolved'; yearId: string }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

export function createSiblingDiscountMemo(): SiblingDiscountMemo {
  return { rules: new Map(), counts: new Map(), academicYearIds: new Map() };
}

/** Student partitions `listForStudents` reads at once. */
export const LIST_FOR_STUDENTS_CONCURRENCY = 16;

/**
 * #477 — per-run cache of each student's grade level, keyed by studentId.
 *
 * The bulk paths need a student's grade *before* fee structures are planned,
 * to drop the fees that do not apply to them. `generate()` resolves the same
 * student a few steps later for the invoice's grade snapshot, so without a
 * memo every bulk student would cost two identical identity round trips.
 *
 * A `null` value is a resolved-but-unknown grade and is cached like any other
 * answer: re-asking identity for a student it has already failed to place
 * costs a round trip per student and returns the same nothing.
 */
export type StudentGradeMemo = Map<string, string | null>;

export function createStudentGradeMemo(): StudentGradeMemo {
  return new Map();
}

// ============================================================================
// EPIC-FB FB-5.4 — invoice provenance ("why") trace response contracts.
// Local contracts (no shared-types schema yet — backend-first, same
// precedent as FamilyOpenInvoicesResponseDto). P1d: no `isActive` anywhere.
// ============================================================================

export interface InvoiceProvenanceSuppressedFeeStructureDto {
  id: string;
  /** Absent when the referent no longer resolves (deleted row) — id-only degrade. */
  name?: string;
  feeType?: string;
}

export interface InvoiceProvenanceLineDto {
  lineId: string;
  description: string;
  source: 'fee_structure' | 'agreement' | 'custom';
  feeStructureId?: string;
  feeStructureVersion?: number;
  feeStructureName?: string;
  agreementId?: string;
  agreementVersion?: number;
  agreementTitle?: string;
  suppressedFeeStructures?: InvoiceProvenanceSuppressedFeeStructureDto[];
  discount?: {
    amount: number;
    reason?: string;
    discountRuleId?: string;
    ruleName?: string;
  };
}

/**
 * EPIC-FB BH-1.2/1.3 — one operator agreement-bypass event on this invoice.
 * Reconstructed from the queryable `finance.agreement.bypassed` audit rows
 * (FinanceAuditService), which the override write path now persists with the
 * real invoiceId. Absent/empty for invoices that were never bypassed.
 */
export interface InvoiceProvenanceOverrideDto {
  agreementId: string;
  agreementTitle?: string;
  requestedFeeStructureIds: string[];
  bypassedAt: string;
  operatorId: string;
}

export interface InvoiceProvenanceDto {
  invoiceId: string;
  invoiceNumber: string;
  feeOverrideMode?: 'catalog' | 'agreement';
  agreementId?: string;
  agreementVersion?: number;
  lines: InvoiceProvenanceLineDto[];
  /**
   * BH-1.2/1.3 — agreement-bypass events for this invoice (from queryable
   * audit rows). Omitted when there are none OR the audit query is
   * unavailable (degrade, WARN, never 5xx).
   */
  overrides?: InvoiceProvenanceOverrideDto[];
}

/**
 * The amounts an active agreement substitutes for the catalog fees it
 * covers, for one student.
 *
 * Extracted so `planAgreementPricing` (what actually gets billed) and
 * `bulkPreview` (what the operator is shown before billing) cannot drift.
 * Issue #465: the wizard previewed agreement-covered students at catalog
 * price, so a family on a NPR 20,000 agreement previewed at NPR 33,000.
 * Two implementations of the same money question is how that happens, so
 * there is now one.
 */
/**
 * The live invoice this agreement chain already priced for the student, if
 * any. Agreements bill once per term per version CHAIN (FB-3.6 mints a new
 * agreementId per version), so the chain is the primary match and the
 * per-version id is a belt-and-braces OR.
 *
 * Split out of `findExistingAgreementInvoice` so `bulkPreview` can ask
 * the same question without throwing (issue #465): the preview previously
 * reported these students as eligible, then generation rejected every one
 * of them with 409 AGREEMENT_ACTIVE.
 */
/**
 * Per-student agreement projection returned by `bulkPreview` (#465). The
 * caller totals a batch as:
 *   catalog(requested structures NOT in suppressedFeeStructureIds)
 *     + agreementAmount
 * so the number an operator confirms is the number that will be billed.
 */
export interface PreviewBillingSource {
  studentId: string;
  billingSource: 'standard' | 'agreement' | 'mixed';
  /** Requested feeTypes the agreement covers. Absent when standard. */
  coveredFeeTypes?: string[];
  /** Requested fee structures the agreement replaces. Absent when standard. */
  suppressedFeeStructureIds?: string[];
  /** What replaces them, in the tenant currency. Absent when standard. */
  agreementAmount?: number;
  /** This agreement already priced an invoice this term — generation will 409. */
  agreementBlocked?: boolean;
}

export function findAgreementInvoiceConflict(
  invoices: Array<{ agreementChainId?: string; agreementId?: string; status: string; invoiceId: string; invoiceNumber: string }>,
  agreementId: string,
  agreementChainId: string,
) {
  return invoices.find(
    (inv) =>
      (inv.agreementChainId === agreementChainId || inv.agreementId === agreementId) &&
      !AGREEMENT_GUARD_DEAD_STATUSES.has(inv.status),
  );
}

/**
 * FIN-AG.5 — which covered fees this agreement chain already priced for the
 * student this term. A fixed total prices the whole term on its first
 * invoice (`all`); a per-student agreement prices fee type by fee type, so
 * a covered fee type billed later still prices at the agreed amount (#753).
 * A requested fee structure an earlier agreement invoice suppressed counts
 * as priced too, so a suppress-only line is never priced twice.
 */
export function agreementPricedFees(
  invoices: ReadonlyArray<{
    agreementChainId?: string;
    agreementId?: string;
    status: string;
    invoiceId: string;
    invoiceNumber: string;
    lineItems?: ReadonlyArray<{ agreementId?: string; feeType?: string; suppressedFeeStructureIds?: string[] }>;
    agreementLockKeys?: string[];
  }>,
  agreementId: string,
  agreementChainId: string,
  agreementType: 'fixed_total' | 'per_student',
): {
  all: boolean;
  feeTypes: Set<string>;
  feeStructureIds: Set<string>;
  invoice?: { invoiceId: string; invoiceNumber: string };
  legacyChainLockAgreementId?: string;
} {
  const live = invoices.filter(
    (inv) =>
      (inv.agreementChainId === agreementChainId || inv.agreementId === agreementId) &&
      !AGREEMENT_GUARD_DEAD_STATUSES.has(inv.status),
  );
  const feeTypes = new Set<string>();
  const feeStructureIds = new Set<string>();
  for (const inv of live) {
    for (const li of inv.lineItems ?? []) {
      if (!li.agreementId) continue;
      if (li.feeType) feeTypes.add(li.feeType);
      for (const id of li.suppressedFeeStructureIds ?? []) feeStructureIds.add(id);
    }
  }
  const first = live[0];
  // A live invoice without agreementLockKeys wrote the chain-wide lock (pre
  // Wave 2). On a per_student chain its fee-typed agreement lines say what it priced.
  const legacy = agreementType === 'per_student'
    ? live.find((inv) => {
        const lines = (inv.lineItems ?? []).filter((li) => li.agreementId);
        return !inv.agreementLockKeys?.length && lines.length > 0 && lines.every((li) => li.feeType);
      })
    : undefined;
  const legacyAgreementId = legacy?.agreementId;
  return {
    all: agreementType === 'fixed_total' && live.length > 0,
    feeTypes,
    feeStructureIds,
    ...(first ? { invoice: { invoiceId: first.invoiceId, invoiceNumber: first.invoiceNumber } } : {}),
    ...(legacyAgreementId ? { legacyChainLockAgreementId: legacyAgreementId } : {}),
  };
}

/** FIN-AG.6 (AG-D4) — the shortest reason an agreement override accepts. */
export const OVERRIDE_REASON_MIN_LENGTH = 10;

/** Every agreement override carries a typed reason, kept on the bypass audit row. */
export function assertOverrideReason(dto: { overrideAgreement?: boolean; overrideReason?: string }): void {
  if (dto.overrideAgreement !== true) return;
  if ((dto.overrideReason ?? '').trim().length >= OVERRIDE_REASON_MIN_LENGTH) return;
  throw new BadRequestException({
    code: FinanceErrors.AGREEMENT_OVERRIDE_REASON_REQUIRED,
    message: `An agreement override needs a reason of at least ${OVERRIDE_REASON_MIN_LENGTH} characters.`,
    field: 'overrideReason',
  });
}

/** The 409 generation throws when the student's agreement already priced this term. */
function agreementActiveConflict(
  agreementId: string,
  coveredFeeTypes: string[],
  conflict: { invoiceId: string; invoiceNumber: string },
): ConflictException {
  return new ConflictException({
    code: FinanceErrors.AGREEMENT_ACTIVE,
    message:
      'This agreement already priced an invoice this term; agreements bill once per term. ' +
      'Pass overrideAgreement to bill standard fees anyway.',
    agreementId,
    existingInvoiceId: conflict.invoiceId,
    existingInvoiceNumber: conflict.invoiceNumber,
    coveredFeeTypes,
  });
}

export function agreementReplacementLines(
  agreement: {
    title: string;
    terms:
      | { agreementType: 'fixed_total'; totalAmount: number }
      | { agreementType: 'per_student'; lines: Array<{ studentId: string; feeType?: string; amount: number }> };
  },
  allocationForStudent: number | null,
  studentId: string,
  coveredFeeTypes: string[],
): Array<{ feeType?: string; description: string; amount: number }> {
  if (agreement.terms.agreementType === 'fixed_total') {
    // `null` allocation = member covered for suppression purposes but with
    // no replacement amount (resolver contract) — suppress only.
    if (allocationForStudent === null) return [];
    return [{
      description: `${agreement.title} (family agreement)`,
      amount: Math.round(allocationForStudent * 100) / 100,
    }];
  }

  const out: Array<{ feeType?: string; description: string; amount: number }> = [];
  for (const line of agreement.terms.lines) {
    if (line.studentId !== studentId) continue;
    // Matching = feeType ∈ the partitioned covered set (settled semantics
    // 5b). Lump-sum lines (no feeType) never match.
    if (line.feeType === undefined || !coveredFeeTypes.includes(line.feeType)) continue;
    out.push({
      feeType: line.feeType,
      description: `${agreement.title} — ${line.feeType} (family agreement)`,
      amount: Math.round(line.amount * 100) / 100,
    });
  }
  return out;
}

/**
 * Refuse ad-hoc lines that bill a receivable.
 *
 * Called at both entry points rather than inside the line builder so the
 * operator is told before any work happens — in bulk the same lines apply to
 * every student, so failing per-student would surface 607 identical errors.
 */
export function assertNoReceivableLines(
  items: ReadonlyArray<{ name: string }> | undefined,
): void {
  for (const item of items ?? []) {
    const hit = RECEIVABLE_LINE_PATTERNS.find((re) => re.test(item.name));
    if (hit) {
      throw new BadRequestException({
        code: FinanceErrors.ARREARS_NOT_BILLABLE,
        message:
          `"${item.name}" looks like a previous balance, which an invoice ` +
          `cannot carry: the money is already owed on the invoice that ` +
          `raised it, and billing it again would charge it twice and ` +
          `overstate this period's income. Remove the line: once issued, ` +
          `the invoice already prints the balance brought forward and the ` +
          `total due without charging it again.`,
      });
    }
  }
}

/**
 * Ad-hoc ("custom") invoice lines, from the operator's own entries.
 *
 * Shared by `generate` and `generateForBulkWorker`; they each built this
 * inline and identically, and a guard that lives in only one of them is a
 * guard on only one of the two ways to raise an invoice.
 */
function buildCustomLineItems(
  items: ReadonlyArray<{ name: string; amount: number; feeType: AdHocFeeType }>,
): InvoiceLineItemData[] {
  return items.map((cli) => {
    const amt = Math.round(cli.amount * 100) / 100;
    return {
      id: uuid(),
      feeStructureId: adHocLineId(cli.feeType, cli.name),
      feeStructureVersion: 1,
      feeType: cli.feeType,
      description: cli.name,
      amount: amt,
      quantity: 1,
      discount: 0,
      discountReason: undefined,
      taxRate: 0,
      taxType: undefined,
      taxAmount: 0,
      total: amt,
      isCustom: true,
    } as InvoiceLineItemData;
  });
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Statuses the same-period guard counts as still billing the period. `paid`
 * is one: a paid term was billed, and leaving it out let a paid term be
 * invoiced again. The annual guard counts the same statuses.
 */
const PERIOD_GUARD_STATUSES = new Set(['draft', 'issued', 'partially_paid', 'overdue', 'paid']);

type GuardLineItems = { lineItems?: ReadonlyArray<{ feeStructureId?: string }> };

/**
 * Whether the invoice bills `feeStructureId` under any id of its family
 * (copies, retired copies and versions, see `fee-families.ts`).
 */
function billsFee(invFeeIds: ReadonlySet<string | undefined>, feeStructureId: string, families?: FeeFamilies): boolean {
  for (const id of feeFamilyOf(feeStructureId, families)) if (invFeeIds.has(id)) return true;
  return false;
}

/**
 * F-08 defence behind DISCOUNT_EXCEEDS_LINE: whatever path built the
 * invoice (agreement lines, custom lines, rule discounts), a negative line
 * or total is never saved or issued: issuing it would post a negative debit.
 */
export function assertNoNegativeAmounts(entity: {
  invoiceNumber?: string;
  grandTotal: number;
  lineItems?: ReadonlyArray<{ id?: string; description?: string; total: number }>;
}): void {
  const negativeLines = (entity.lineItems ?? []).filter((li) => li.total < 0);
  if (entity.grandTotal >= 0 && negativeLines.length === 0) return;
  throw new BadRequestException({
    code: FinanceErrors.INVOICE_TOTAL_NEGATIVE,
    message:
      `Invoice ${entity.invoiceNumber ?? ''} has a negative ` +
      (negativeLines.length > 0 ? `line (${negativeLines.map((li) => li.description ?? li.id).join(', ')})` : 'total') +
      '; nothing was saved',
    params: { grandTotal: entity.grandTotal, lineIds: negativeLines.map((li) => li.id) },
  });
}

/**
 * F-08: an operator discount larger than its fee line made a negative line,
 * and issuing it posted a negative debit. A discount equal to the line is
 * allowed (total 0); more is refused with DISCOUNT_EXCEEDS_LINE.
 */
export function discountsExceedingLine(
  fees: ReadonlyArray<{ feeStructureId: string; name: string; amount: number }>,
  discounts: ReadonlyArray<{ feeStructureId: string; amount: number }> | undefined,
): { blocker: InvoiceBlocker; error: BadRequestException } | null {
  const byId = new Map(fees.map((fs) => [fs.feeStructureId, fs]));
  const over = (discounts ?? []).filter((d) => {
    const fee = byId.get(d.feeStructureId);
    return fee !== undefined && Math.round(d.amount * 100) > Math.round(fee.amount * 100);
  });
  if (over.length === 0) return null;
  const message = over
    .map((d) => `A discount of ${d.amount} is more than ${byId.get(d.feeStructureId)!.name} (${byId.get(d.feeStructureId)!.amount})`)
    .join('; ');
  const feeStructureIds = over.map((d) => d.feeStructureId);
  return {
    blocker: { code: 'DISCOUNT_EXCEEDS_LINE', message, feeStructureIds },
    error: new BadRequestException({ code: FinanceErrors.DISCOUNT_EXCEEDS_LINE, message, params: { feeStructureIds } }),
  };
}

/**
 * The invoice that makes billing these fees for `billingPeriod` a duplicate,
 * if any: one that already bills ANY of them in that period, under the
 * requested id or another id of the same fee (`families`). The one rule
 * behind `findDuplicateInvoice`, the bulk paths and the billable-fees read.
 *
 * It used to need every requested fee on one invoice, so asking for
 * [tuition, exam] after tuition alone was billed passed the guard and billed
 * tuition a second time.
 */
export function findPeriodDuplicate<T extends GuardLineItems & { status: string; billingPeriod?: string; billingPeriodKey?: string }>(
  invoices: readonly T[],
  feeStructureIds: readonly string[],
  billingPeriod: string | undefined,
  adHocLines?: ReadonlyArray<{ name: string; feeType: AdHocFeeType }>,
  families?: FeeFamilies,
  rangeOf?: PeriodRangeOf,
): T | undefined {
  const periodKey = billingPeriod ? normaliseBillingPeriod(billingPeriod) : '';
  if (!periodKey) return undefined;
  const requested = { key: periodKey, range: rangeOf?.(billingPeriod) };

  // Ad-hoc lines carry a DERIVED `feeStructureId` (see `adHocLineId`), so an
  // identical ad-hoc charge has the same id on every invoice. Before it was
  // derived it was random per line, so "Lost library book — 500" could be
  // billed twice in one period and this guard saw two unrelated fees.
  const adHocIds = (adHocLines ?? []).map(l => adHocLineId(l.feeType, l.name));

  return invoices.find(inv => {
    if (!PERIOD_GUARD_STATUSES.has(inv.status)) return false;
    if (!billsPeriod(inv, requested, rangeOf)) return false;
    // A row without line items covers no fee, so it can never duplicate.
    const invFeeIds = new Set((inv.lineItems ?? []).map(li => li.feeStructureId));

    return (
      feeStructureIds.some(id => billsFee(invFeeIds, id, families)) ||
      adHocIds.some(id => invFeeIds.has(id))
    );
  });
}

/**
 * Which of `feeStructureIds` the invoice already bills, named by the
 * requested id even when the invoice billed another id of the same fee.
 */
export function billedFeeIds(
  inv: GuardLineItems,
  feeStructureIds: readonly string[],
  families?: FeeFamilies,
): string[] {
  const invFeeIds = new Set((inv.lineItems ?? []).map(li => li.feeStructureId));
  return feeStructureIds.filter(id => billsFee(invFeeIds, id, families));
}

/** Whether an invoice labelled `stored` that bills `feeId` counts for that fee's year. */
export type YearBoundMatch = (stored: string | undefined, feeId: string) => boolean;

/** `academicYearLabels` widens the year filter to every label the year's bills are stored under. */
function pushYearFilter(
  options: { academicYear?: string; academicYearLabels?: string[] },
  parts: string[],
  values: Record<string, any>,
): void {
  const labels = options.academicYearLabels;
  if (!labels || labels.length < 2) {
    parts.push('academicYear = :academicYear');
    values[':academicYear'] = options.academicYear;
    return;
  }
  const keys = labels.map((label, i) => {
    values[`:academicYear${i}`] = label;
    return `:academicYear${i}`;
  });
  // A bill's own year id decides; only a bill without one goes by its label.
  const list = keys.join(', ');
  parts.push(`(academicYearId IN (${list}) OR (attribute_not_exists(academicYearId) AND academicYear IN (${list})))`);
}

/**
 * A fee tied to a year by id can only be billed for that year, so an invoice
 * billing it counts even when its label is one no year answers to any more:
 * labels go stale when a year is renamed. A label naming another of the
 * school's years, and not the fee's own, is left out.
 */
export function yearBoundMatch(
  fees: ReadonlyArray<{ feeStructureId: string; academicYear?: string; academicYearId?: string }>,
  years: ReadonlyArray<{ yearId: string; name: string }>,
): YearBoundMatch {
  const byId = new Map(fees.map(fs => [fs.feeStructureId, fs]));
  return (stored, feeId) => {
    const fee = byId.get(feeId);
    if (!fee?.academicYearId) return false;
    if (!stored || (!!fee.academicYear && sameYear(stored, fee.academicYear))) return true;
    return !years.some(y => y.yearId !== fee.academicYearId && (y.yearId === stored || sameYear(y.name, stored)));
  };
}

/**
 * The first invoice in `academicYear` already billing each of `feeIds`
 * (under any id of the fee's family), keyed by the requested id. Only
 * invoices whose status `counts` are considered. An invoice is in the year
 * when it carries the year's label,
 * compared like fee-billable does, or the year's id: enrollment invoices
 * written before FIN-2.11 stored the id; or when `bound` says so.
 */
function findBilledInYear<T extends GuardLineItems & { academicYear?: string; status?: string }>(
  invoices: readonly T[],
  feeIds: readonly string[],
  academicYear: string | undefined,
  families: FeeFamilies | undefined,
  counts: (status: string | undefined) => boolean,
  academicYearId?: string,
  bound?: YearBoundMatch,
): Map<string, T> {
  const billed = new Map<string, T>();
  if (!academicYear || feeIds.length === 0) return billed;
  const inYear = (stored: string | undefined): boolean =>
    !!stored && (sameYear(stored, academicYear) || (!!academicYearId && stored === academicYearId));
  for (const inv of invoices) {
    if (!counts(inv.status)) continue;
    const labelled = inYear(inv.academicYear);
    const invFeeIds = new Set((inv.lineItems ?? []).map(li => li.feeStructureId));
    for (const id of feeIds) {
      if (!billed.has(id) && (labelled || bound?.(inv.academicYear, id)) && billsFee(invFeeIds, id, families)) billed.set(id, inv);
    }
  }
  return billed;
}

/**
 * The invoice already billing each of `oneTimeFeeIds` in `academicYear`, by
 * fee. A one-time fee bills once a year whatever the invoice's status.
 */
export function findBilledOneTimeFees<T extends GuardLineItems & { academicYear?: string }>(
  invoices: readonly T[],
  oneTimeFeeIds: readonly string[],
  academicYear: string | undefined,
  families?: FeeFamilies,
  academicYearId?: string,
  bound?: YearBoundMatch,
): Map<string, T> {
  return findBilledInYear(invoices, oneTimeFeeIds, academicYear, families, () => true, academicYearId, bound);
}

/**
 * The invoice already billing each of `annualFeeIds` in `academicYear`, by
 * fee. An annual fee bills once a year, whatever billing period it was
 * billed under; an invoice counts while the period guard would count it
 * (`PERIOD_GUARD_STATUSES`), so cancelling the invoice frees the fee.
 */
export function findBilledAnnualFees<T extends GuardLineItems & { academicYear?: string; status: string }>(
  invoices: readonly T[],
  annualFeeIds: readonly string[],
  academicYear: string | undefined,
  families?: FeeFamilies,
  academicYearId?: string,
  bound?: YearBoundMatch,
): Map<string, T> {
  return findBilledInYear(invoices, annualFeeIds, academicYear, families, s => !!s && PERIOD_GUARD_STATUSES.has(s), academicYearId, bound);
}

/**
 * FIN-AG.8 (AG-D3) — the live agreement invoice that already prices one of
 * `fees` for the student, if any. A live agreement line counts as billing
 * its `suppressedFeeStructureIds`: an annual or one-time fee for its academic
 * year, any other fee for its academic year and billing period. So once an
 * agreement invoice covers a fee, the fee is not billed again at catalog,
 * even after the agreement is cancelled.
 */
export function findAgreementPricedFee<T extends {
  status: string;
  academicYear?: string;
  billingPeriod?: string;
  billingPeriodKey?: string;
  lineItems?: ReadonlyArray<{ agreementId?: string; suppressedFeeStructureIds?: string[] }>;
}>(
  invoices: readonly T[],
  fees: ReadonlyArray<{ feeStructureId: string; frequency?: string }>,
  dto: { academicYear?: string; academicYearId?: string; billingPeriod?: string },
  families?: FeeFamilies,
  rangeOf?: PeriodRangeOf,
  bound?: YearBoundMatch,
): { invoice: T; feeStructureIds: string[] } | undefined {
  if (!dto.academicYear || fees.length === 0) return undefined;
  const periodKey = dto.billingPeriod ? normaliseBillingPeriod(dto.billingPeriod) : '';
  const requested = { key: periodKey, range: rangeOf?.(dto.billingPeriod) };
  for (const inv of invoices) {
    if (AGREEMENT_GUARD_DEAD_STATUSES.has(inv.status)) continue;
    const stored = inv.academicYear;
    const labelled = !!stored && (sameYear(stored, dto.academicYear) || (!!dto.academicYearId && stored === dto.academicYearId));
    const suppressed = new Set<string | undefined>(
      (inv.lineItems ?? []).filter((li) => li.agreementId).flatMap((li) => li.suppressedFeeStructureIds ?? []),
    );
    if (suppressed.size === 0) continue;
    const yearly = billedOnce;
    const hit = fees.filter(
      (fs) => billsFee(suppressed, fs.feeStructureId, families) &&
        (yearly(fs) ? labelled || !!bound?.(stored, fs.feeStructureId) : labelled && !!periodKey && billsPeriod(inv, requested, rangeOf)),
    );
    if (hit.length > 0) return { invoice: inv, feeStructureIds: hit.map((fs) => fs.feeStructureId) };
  }
  return undefined;
}

/**
 * The student's agreement invoices the FIN-AG.8 guard checks: every chain's
 * but the one pricing this invoice, whose own invoices the FIN-AG.5 already
 * priced check handles. A covered fee another chain already priced (an
 * agreement cancelled and recreated, say) is refused, not priced again.
 */
function otherChainAgreementInvoices<T extends { agreementChainId?: string; lineItems?: ReadonlyArray<{ agreementId?: string }> }>(
  invoices: readonly T[],
  agreementPlan: { agreementChainId: string } | null | undefined,
): T[] {
  return invoices.filter(
    (inv) => inv.lineItems?.some((li) => li.agreementId) && (!agreementPlan || inv.agreementChainId !== agreementPlan.agreementChainId),
  );
}

function feePricedByAgreementError(priced: { invoice: { invoiceId: string; invoiceNumber: string }; feeStructureIds: string[] }): ConflictException {
  return new ConflictException({
    code: FinanceErrors.FEE_PRICED_BY_AGREEMENT,
    message:
      `Invoice ${priced.invoice.invoiceNumber} already bills these fees under a family agreement this term, ` +
      'so they are not billed again at the catalog price. Cancel that invoice first, or leave the fees out.',
    invoiceId: priced.invoice.invoiceId,
    invoiceNumber: priced.invoice.invoiceNumber,
    feeStructureIds: priced.feeStructureIds,
  });
}

function notApplicableMessage(
  fs: FeeStructureEntity,
  reason: FeeNotApplicableReason,
  gradeLevel: string,
  enrollmentType: FeeEnrollmentType | null | undefined,
): string {
  if (reason === 'grade') {
    return `Fee structure "${fs.name}" (${fs.feeStructureId}) is not applicable to grade ${gradeLevel}. Valid grades: ${fs.gradeLevels.join(', ')}`;
  }
  return (
    `Fee structure "${fs.name}" (${fs.feeStructureId}) is only for ` +
    `${(fs.enrollmentTypes ?? []).join(', ')} students; this student is ${enrollmentType}.`
  );
}

function notAssignedMessage(fees: FeeStructureEntity[]): string {
  const names = fees.map(fs => `"${fs.name}" (${fs.feeStructureId})`).join(', ');
  return `This student is not assigned to the opt-in fee ${names} on the billing date.`;
}

/** An invoice's lines and totals, built the one way every generation path builds them. */
interface BuiltInvoiceLines {
  lineItems: InvoiceLineItemData[];
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  grandTotal: number;
  taxSummary: Array<{ taxType: string; taxableAmount: number; taxRate: number; taxAmount: number }>;
}

/**
 * The fee an INVOICE_PERIOD claim stands for: the least id of the fee's family,
 * so two creates billing different ids of one fee (a copy, a version, a
 * re-created fee) claim the same row.
 */
export function periodClaimFeeId(feeStructureId: string, families?: FeeFamilies): string {
  return [...feeFamilyOf(feeStructureId, families)].sort()[0];
}

/**
 * The period part of an INVOICE_PERIOD claim. Every enrollment invoice bills
 * the period "Enrollment", so its claim is per academic year: a student
 * enrolled again the next year is billed again.
 */
export function periodClaimPeriod(billingPeriodKey: string, enrollmentInvoice: boolean, academicYear?: string): string {
  const year = enrollmentInvoice && academicYear ? normaliseBillingPeriod(academicYear) : '';
  return year ? `${billingPeriodKey}@${year}` : billingPeriodKey;
}

/**
 * The period part of a yearly fee's claim: an annual or one-time fee is billed
 * once a year, whatever the bill's period. Upper case, so that no normalised
 * period label can equal it.
 */
export function yearlyClaimPeriod(fee: { academicYearId?: string }, academicYear?: string): string | undefined {
  const year = fee.academicYearId ?? (academicYear ? normaliseBillingPeriod(academicYear) : '');
  return year ? `YEARLY@${year}` : undefined;
}

const isYearly = billedOnce;

/** What an overridden draft issue writes in its issuing transaction (FIN-AG.6/AG.12). */
interface DraftIssueBypass {
  /** The `overridden` agreement audit row and the queryable bypass row. */
  items: NonNullable<TransactWriteCommandInput['TransactItems']>;
  /** Period claims a claimless draft takes as it is issued. */
  periodClaimKeys: string[];
}

/** Everything `generate()` decides before it writes, and what would stop it. */
interface InvoicePlan {
  feeStructures: FeeStructureEntity[];
  agreementPlan: AgreementPricingPlan | null;
  bypassMarker: AgreementBypassMarker | null;
  built: BuiltInvoiceLines;
  /** Always empty in generate mode: there, each one throws instead. */
  blockers: InvoiceBlocker[];
  /** What the operator should know that does not stop the invoice, such as an unverified join date. */
  notices: InvoiceNotice[];
  /** The requested fees' families, read at most once per request. */
  families: () => Promise<FeeFamilies>;
  /** The days the billing period covers, when the year and its terms could be read. */
  billingPeriodRange?: string;
}

/**
 * What generation accepts from callers inside finance. `proRateDiscounts` is
 * set by the enrollment webhook, which prices the period the student joined
 * in; other paths look the year and the student's enrollment up
 * (`resolveProRate`). HTTP bodies cannot carry it (the schema strips it), and
 * the controller drops `enrollmentId`, which only the webhook may send.
 */
export type GenerateInvoiceInput = GenerateInvoiceDto & {
  overrideAgreement?: boolean;
  /** FIN-AG.6 — why the operator bills catalog prices over the agreement; at least 10 characters. */
  overrideReason?: string;
  proRateDiscounts?: ProRateDiscount[];
  /** Set by the server from the year lookup; never taken from a request. */
  academicYearId?: string;
};

/** Per-call inputs to the planner that are not part of the request body. */
export interface InvoicePlanOptions {
  /**
   * The student's enrollment type, when the caller already resolved it (the
   * bulk paths seed it once per run). Undefined means look it up if needed.
   */
  enrollmentType?: FeeEnrollmentType | null;
  /** Fee structures already read for this run; the planner picks the requested ones. */
  feeStructures?: FeeStructureEntity[];
  /** The run's fee families (`FeeStructuresService.getFeeFamilies`), covering the requested fees. */
  families?: FeeFamilies;
  /**
   * The bulk duplicate check already applied the same period, annual and
   * one-time rules on this student's fees, so the planner skips repeating
   * those invoice scans (#553).
   */
  duplicatesChecked?: boolean;
  /**
   * #1589 — the requested opt-in fees the student is assigned on the billing
   * date, when the bulk run already read them (`seedFeeAssignmentMemo`).
   * Undefined means read them.
   */
  assignedFeeIds?: ReadonlySet<string>;
}

/** The lines a preview shows: requested fees in request order, then agreement and one-off lines. */
function toPreviewLines(plan: InvoicePlan): InvoicePreviewLine[] {
  const suppressed = new Set(plan.agreementPlan?.suppressedFeeStructureIds ?? []);
  const standardByFee = new Map(
    plan.built.lineItems
      .filter(li => !li.isCustom && !li.agreementId)
      .map(li => [li.feeStructureId, li] as const),
  );
  const lines: InvoicePreviewLine[] = [];
  for (const fs of plan.feeStructures) {
    if (suppressed.has(fs.feeStructureId)) {
      const taxAmount = fs.amount > 0 ? round2(Math.round(fs.amount * fs.taxRate) / 100) : 0;
      lines.push({
        feeStructureId: fs.feeStructureId,
        kind: 'fee',
        name: fs.name,
        amount: fs.amount,
        discount: 0,
        taxAmount,
        total: round2(fs.amount + taxAmount),
        suppressed: true,
      });
      continue;
    }
    const li = standardByFee.get(fs.feeStructureId);
    if (!li) continue;
    const discountSource = li.discountRuleId
      ? (li.discountReason?.startsWith('sibling_discount') ? 'sibling_rule' : 'concession_rule')
      : li.discount > 0 ? 'manual' : undefined;
    lines.push({
      feeStructureId: fs.feeStructureId,
      kind: 'fee',
      name: li.description,
      amount: li.amount,
      discount: li.discount,
      ...(discountSource ? { discountSource } : {}),
      taxAmount: li.taxAmount,
      total: li.total,
    });
  }
  for (const li of plan.built.lineItems) {
    if (!li.agreementId) continue;
    lines.push({ kind: 'agreement', name: li.description, amount: li.amount, discount: li.discount, taxAmount: li.taxAmount, total: li.total });
  }
  for (const li of plan.built.lineItems) {
    if (!li.isCustom) continue;
    lines.push({ kind: 'one_off', name: li.description, amount: li.amount, discount: li.discount, taxAmount: li.taxAmount, total: li.total });
  }
  return lines;
}

/** Students `bulk-preview?detail=lines` prices in one request; larger selections go per grade. */
export const BULK_PREVIEW_DETAIL_LIMIT = 500;

/** Concurrent students in a preview's per-student pass. */
const PREVIEW_CONCURRENCY = 10;

/**
 * What a bulk run will do with one student before pricing them: skip them
 * (nothing applies, or they are already billed) or bill these fees.
 */
export type BulkStudentResolution =
  | { status: 'no_applicable_fees' }
  | { status: 'duplicate'; invoiceId: string; invoiceNumber: string; invoiceStatus: InvoiceStatus }
  | { status: 'billable'; applicableFeeIds: string[] };

/**
 * Per-run cache of each student's enrollment type for the run's academic
 * year, keyed by studentId. Empty when no requested fee is limited by
 * enrollment type, which is the case that needs no academics read.
 */
export type EnrollmentTypeMemo = Map<string, FeeEnrollmentType | null>;

export function createEnrollmentTypeMemo(): EnrollmentTypeMemo {
  return new Map();
}

/** Inclusive due and issue date bounds (YYYY-MM-DD) of an invoice list. */
export interface InvoiceDateRange {
  dueFrom?: string;
  dueTo?: string;
  issuedFrom?: string;
  issuedTo?: string;
}

/** The staff invoice list's filters, as the controller normalizes them. */
export type InvoiceListFilters = InvoiceDateRange & {
  status?: string | string[];
  studentId?: string;
  academicYear?: string;
  gradeLevel?: string;
  billingSource?: 'agreement' | 'standard';
  agreementChainId?: string;
  /** Invoice-number prefix. */
  invoiceNumber?: string;
  /** Normalized student name or number term. */
  search?: string;
};

/**
 * Whether the staff list reads the grade's own index (GSI14): a grade with no
 * student and no name search, which each read the student's partition instead.
 */
export function readsGradeIndex(filters: Pick<InvoiceListFilters, 'gradeLevel' | 'studentId' | 'search'>): boolean {
  return !!filters.gradeLevel?.trim() && !filters.studentId && !filters.search;
}

/** How long a school's invoice totals are reused for the same filters. */
const TOTALS_CACHE_TTL_MS = 60_000;
const TOTALS_CACHE_MAX_ENTRIES = 200;
const SORT_CACHE_TTL_MS = 60_000;
const SORT_CACHE_MAX_ENTRIES = 20;

/** The cache key of `totals`: tenant, school and the filters, in a fixed order. */
export function invoiceTotalsCacheKey(
  tenantId: string,
  schoolId: string,
  filters: InvoiceListFilters,
  monthBy: InvoiceTotalsMonthBy,
): string {
  const normalized = Object.entries({ ...filters, monthBy })
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => [name, Array.isArray(value) ? [...value].sort() : value] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `${tenantId}:${schoolId}:${JSON.stringify(normalized)}`;
}

const forecastRow = (i: Invoice) => ({
  invoiceId: i.id,
  studentId: i.studentId,
  status: i.status,
  grandTotal: i.grandTotal,
  amountCredited: i.amountCredited,
  amountDue: i.amountDue,
  dueDate: (i.dueDate ?? '').slice(0, 10),
});

/**
 * The school index is sorted by status, so these are the only runs that can
 * hold the asked statuses. Overdue also covers past-due part-paid bills.
 */
function statusSortPrefixes(status: string | string[]): string[] {
  const asked = new Set([status].flat());
  if (asked.has('overdue')) asked.add('partially_paid');
  return [...asked].map((s) => GSIKeyBuilder.entitySort('INVOICE', `${s}#`));
}

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');
  /** What `totals` reads before it stops and reports `truncated`, well inside the API's 29 s. */
  totalsLimits = { pageSize: 500, maxInvoices: 10_000, maxPages: 40, timeBudgetMs: 15_000 };
  private readonly totalsCache = new Map<string, { value: InvoiceTotalsResponse; at: number; revision: number }>();
  /** Above these a sort is not offered: an order over part of the list would be wrong. */
  sortLimits = { pageSize: 500, maxInvoices: 50_000, maxPages: 200, timeBudgetMs: 18_000 };
  private readonly sortCache = new Map<string, { rows: SortedRow[]; at: number }>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: FinanceEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly sequenceService: SequenceService,
    private readonly feeStructuresService: FeeStructuresService,
    private readonly studentAccountsService: StudentAccountsService,
    private readonly pdfLogoOptimizer: PdfLogoOptimizerService,
    // Optional (`?`) ONLY so the many pre-FB spec harnesses that construct
    // this service manually with 8 positional mocks keep compiling —
    // mirror of BulkInvoiceGenerateWorker.metrics. At runtime Nest DI
    // always supplies the provider (declared in every module that
    // locally provides InvoicesService; pinned by module-wiring.spec.ts).
    private readonly agreementResolver?: AgreementResolverService,
    // FB-5.2 — same spec-harness-tolerance rationale as the resolver above.
    private readonly siblingCountResolver?: SiblingCountResolver,
    // BH-1.2/1.3 — queryable AGREEMENT_BYPASSED audit rows + provenance
    // overrides[]. Optional (`?`) with the same spec-harness rationale: the
    // golden/agreement/sibling/provenance harnesses construct this service
    // with positional mocks and don't pass it. At runtime Nest DI always
    // supplies the provider (every module that locally provides
    // InvoicesService already provides FinanceAuditService — for its
    // StudentAccountsService dep; pinned by module-wiring.spec.ts).
    private readonly financeAuditService?: FinanceAuditService,
    // #1589 — optional for the same spec-harness reason. Without it no opt-in
    // fee is billed (an unknown assignment never bills).
    private readonly feeAssignmentResolver?: FeeAssignmentResolver,
    @Optional() private readonly paperCheck?: PaperCheckService,
  ) {}

  /** The check address a money paper prints, or undefined while the switch is off. */
  async printCheck(paper: MoneyPaper, context: RequestContext): Promise<string | undefined> {
    return this.paperCheck?.mark(paper, context);
  }

  async withdrawCheck(id: string, tenantId: string): Promise<void> {
    await this.paperCheck?.withdraw(id, tenantId);
  }

  /** A draft was never given to anyone, so it carries no code. */
  async invoiceCheckAddress(invoice: InvoiceEntity, context: RequestContext): Promise<string | undefined> {
    if (invoice.status === 'draft') return undefined;
    return this.printCheck({
      kind: 'invoice',
      id: invoice.invoiceId,
      schoolName: invoice.schoolName,
      number: invoice.invoiceNumber,
      studentName: invoice.studentName,
      issuedOn: invoice.issuedDate,
      content: {
        number: invoice.invoiceNumber,
        issuedDate: invoice.issuedDate,
        currency: invoice.currency,
      },
      withdrawn: invoice.status === 'cancelled',
    }, context);
  }

  /**
   * EPIC-FB settled semantics (epic §3.3; FB-3.3/FB-3.4) — the ONE
   * agreement hook shared by all three generation paths (manual single,
   * bulk worker, enrollment webhook). For billing date D = the invoice's
   * issue/billing date:
   *
   *   1. BILLING_AGREEMENTS_ENABLED === 'false' → standard path; the
   *      resolver is never called (FB-3.9 flag-off contract).
   *   2. Resolve the student's active agreement on D via
   *      AgreementResolverService (memoized per bulk run — pass ONE
   *      caller-owned `memo` Map per job).
   *   3. No agreement → return null; output stays BYTE-IDENTICAL to the
   *      pre-agreement standard path (pinned by the golden spec).
   *   4. Agreement + overrideAgreement:true → standard fees exactly as
   *      requested; emit AGREEMENT_BYPASSED audit (controller has already
   *      enforced billing:manage for the flag).
   *   5. Agreement, no override → partition the requested fee structures
   *      by feeType ∈ coveredFeeTypes:
   *        - covered set empty → standard lines only, NO agreement fields;
   *        - else run the duplicate-billing guard (409 AGREEMENT_ACTIVE),
   *          then suppress the covered structures and build replacement
   *          lines (fixed_total → ONE line at the student's allocation;
   *          per_student → one line per matching lines[] entry with
   *          feeType ∈ covered).
   *
   * Callers run this hook BEFORE the Sprint A.1 gradeLevel snapshot block
   * (PR-CA convention) so snapshotting runs identically on agreement
   * invoices.
   */
  /** FIN-AG.12 — the `overridden` row on the bypassed agreement's chain. */
  private agreementOverrideAudit(
    bypass: AgreementBypassMarker,
    schoolId: string,
    studentId: string,
    invoiceId: string,
    context: RequestContext,
  ) {
    return createAgreementAuditEntity(context.tenantId, {
      schoolId,
      agreementChainId: bypass.agreementChainId,
      agreementId: bypass.agreementId,
      action: 'overridden',
      actorId: context.userId,
      actorEmail: context.email,
      actorRole: context.role,
      termsHash: bypass.agreementTermsHash,
      termsVersion: bypass.agreementTermsVersion,
      reason: bypass.overrideReason,
      studentId,
      invoiceId,
    });
  }

  /**
   * A fixed total's line prices every fee type it covers, requested or not.
   * The fee structures other chains' agreement invoices replaced whose type
   * this plan covers, so the FIN-AG.8 guard checks them too (in its usual
   * year and period scope).
   */
  private async wholeTermFees(
    schoolId: string,
    otherChainInvoices: ReadonlyArray<{ lineItems?: ReadonlyArray<{ agreementId?: string; suppressedFeeStructureIds?: string[] }> }>,
    agreementPlan: AgreementPricingPlan | null | undefined,
    requested: ReadonlyArray<{ feeStructureId: string }>,
    context: RequestContext,
  ): Promise<FeeStructureEntity[]> {
    if (!agreementPlan?.wholeTermFeeTypes?.length) return [];
    const have = new Set(requested.map((fs) => fs.feeStructureId));
    const ids = [...new Set(otherChainInvoices.flatMap((inv) =>
      (inv.lineItems ?? []).filter((li) => li.agreementId).flatMap((li) => li.suppressedFeeStructureIds ?? [])))]
      .filter((id) => !have.has(id));
    if (ids.length === 0) return [];
    const types = new Set(agreementPlan.wholeTermFeeTypes);
    return (await this.feeStructuresService.getByIds(schoolId, ids, context))
      .filter((fs) => fs.feeType !== undefined && types.has(fs.feeType));
  }

  private async planAgreementPricing(
    schoolId: string,
    studentId: string,
    billingDateOrToday: string | undefined,
    feeStructures: Array<{ feeStructureId: string; feeType?: string; taxRate?: number; amountVaries?: boolean }>,
    overrideAgreement: boolean | undefined,
    context: RequestContext,
    memo?: AgreementResolutionMemo,
    overrideReason?: string,
  ): Promise<AgreementDecision> {
    const none: AgreementDecision = { plan: null, bypass: null, alreadyPriced: null };
    if (!(await financeSwitchOn('finAgreements', context.tenantId))) return none;
    // Spec-harness tolerance only (see constructor note) — Nest DI always
    // wires the resolver in production.
    if (!this.agreementResolver) return none;

    // FIN-AG.17 — D is the invoice's issue date, or the school's today
    // (tenant timezone), never UTC's: the day can differ around midnight.
    const billingDate = billingDateOrToday || await this.schoolToday(context);
    const resolved = await this.agreementResolver.getActiveAgreementForStudent(
      studentId,
      schoolId,
      billingDate,
      context,
      memo,
    );
    if (!resolved) return none;
    const { agreement, allocationForStudent } = resolved;

    const agreementChainId = agreement.versionParentId || agreement.agreementId;
    const coveredTypeSet = new Set<string>(agreement.coveredFeeTypes as string[]);
    const covered = feeStructures.filter(
      (fs) => !fs.amountVaries && fs.feeType !== undefined && coveredTypeSet.has(fs.feeType),
    );
    const pricedFees = () =>
      this.findAgreementPricedFees(studentId, agreement.agreementId, agreementChainId, agreement.terms.agreementType, context);

    if (overrideAgreement === true) {
      // FIN-AG.6 (AG-D4) — once the chain priced a covered fee this term, a
      // catalog bill for it would charge the family twice.
      if (covered.length > 0) {
        const priced = await pricedFees();
        const hit = covered.filter(
          (fs) => priced.all || priced.feeTypes.has(fs.feeType as string) || priced.feeStructureIds.has(fs.feeStructureId),
        );
        if (hit.length > 0 && priced.invoice) {
          throw new ConflictException({
            code: FinanceErrors.AGREEMENT_ALREADY_PRICED,
            message:
              `Invoice ${priced.invoice.invoiceNumber} already priced these fees under the family agreement this term. ` +
              'An override cannot bill them again at the catalog price.',
            agreementId: agreement.agreementId,
            existingInvoiceId: priced.invoice.invoiceId,
            existingInvoiceNumber: priced.invoice.invoiceNumber,
            feeStructureIds: hit.map((fs) => fs.feeStructureId),
          });
        }
      }
      const requestedFeeStructureIds = feeStructures.map((fs) => fs.feeStructureId);
      // Immediate SIEM CloudWatch line (unchanged — pinned by
      // agreement.spec.ts). The QUERYABLE FinanceAuditService row can't be
      // written here (no invoiceId yet); the returned marker threads the
      // bypass back to the caller, which emits it post-persist (BH-1.2/1.3).
      this.auditLogger.log(
        AuditAction.AGREEMENT_BYPASSED,
        {
          tenantId: context.tenantId,
          userId: context.userId,
          userEmail: context.email,
          userRole: context.role,
        },
        { type: 'AGREEMENT', id: agreement.agreementId, name: agreement.title },
        {
          schoolId,
          studentId,
          requestedFeeStructureIds,
        },
      );
      return {
        ...none,
        bypass: {
          bypassed: true,
          agreementId: agreement.agreementId,
          agreementChainId: agreement.versionParentId || agreement.agreementId,
          agreementTermsHash: agreementTermsHash(agreement),
          ...(agreement.approvedBy ? { agreementTermsVersion: agreementTermsVersionOf(agreement) } : {}),
          agreementTitle: agreement.title,
          requestedFeeStructureIds,
          ...(overrideReason ? { overrideReason } : {}),
        },
      };
    }

    if (covered.length === 0) return none;

    // Round-3 fix A — the per-term guard keys on the version CHAIN, not the
    // per-version agreementId (FB-3.6 mints a new id per version).
    const priced = await pricedFees();
    const isPriced = (fs: { feeStructureId: string; feeType?: string }) =>
      priced.all || priced.feeTypes.has(fs.feeType as string) || priced.feeStructureIds.has(fs.feeStructureId);
    const dropped = covered.filter(isPriced);
    const suppressed = covered.filter((fs) => !isPriced(fs));
    const alreadyPriced: AgreementAlreadyPriced | null =
      dropped.length > 0 && priced.invoice
        ? {
            agreementId: agreement.agreementId,
            feeStructureIds: dropped.map((fs) => fs.feeStructureId),
            coveredFeeTypes: [...new Set(dropped.map((fs) => fs.feeType as string))],
            invoiceId: priced.invoice.invoiceId,
            invoiceNumber: priced.invoice.invoiceNumber,
          }
        : null;
    if (suppressed.length === 0) return { ...none, alreadyPriced };

    // AG-D11: activation refuses a covered fee type the school taxes, but a
    // fee structure taxed after activation must not have its tax stripped.
    const taxed = suppressed.filter((fs) => (fs.taxRate ?? 0) > 0);
    if (taxed.length > 0) {
      const feeTypes = [...new Set(taxed.map((fs) => fs.feeType as string))];
      throw new BadRequestException({
        code: FinanceErrors.AGREEMENT_COVERS_TAXED_FEE,
        message:
          `The family agreement covers ${feeTypes.join(', ')}, which this fee structure taxes. ` +
          'Agreement lines carry no tax: set the tax rate to 0, or remove the fee type from the agreement.',
        params: { feeTypes, feeStructureIds: taxed.map((fs) => fs.feeStructureId) },
      });
    }

    const suppressedFeeStructureIds = suppressed.map((fs) => fs.feeStructureId);
    const coveredFeeTypes = [...new Set(suppressed.map((fs) => fs.feeType as string))];

    const baseLine = {
      quantity: 1,
      discount: 0,
      discountReason: undefined,
      taxRate: 0,
      taxType: undefined,
      taxAmount: 0,
      agreementId: agreement.agreementId,
      agreementVersion: agreement.version,
      suppressedFeeStructureIds,
    };
    const agreementLines: InvoiceLineItemData[] = agreementReplacementLines(
      agreement,
      allocationForStudent,
      studentId,
      coveredFeeTypes,
    ).map((line) => ({
      ...baseLine,
      id: uuid(),
      feeStructureId: uuid(),
      ...(line.feeType !== undefined ? { feeType: line.feeType } : {}),
      description: line.description,
      amount: line.amount,
      total: line.amount,
    }));

    return {
      ...none,
      alreadyPriced,
      plan: {
        agreementId: agreement.agreementId,
        agreementVersion: agreement.version,
        agreementChainId,
        agreementEffectiveTo: agreement.effectiveTo,
        agreementStatus: agreement.status,
        ...(agreement.pricesUntil ? { agreementPricesUntil: agreement.pricesUntil } : {}),
        suppressedFeeStructureIds,
        coveredFeeTypes,
        agreementLines,
        ...(agreement.terms.agreementType === 'per_student' ? { lockFeeTypes: coveredFeeTypes } : {}),
        ...(priced.legacyChainLockAgreementId ? { legacyChainLockAgreementId: priced.legacyChainLockAgreementId } : {}),
        ...(agreement.terms.agreementType === 'fixed_total' ? { wholeTermFeeTypes: [...coveredTypeSet] } : {}),
        provenance: {
          agreementTermsVersion: agreementTermsVersionOf(agreement),
          agreementTermsHash: agreementTermsHash(agreement),
          ...(agreement.approvedBy ? { agreementApprovedBy: agreement.approvedBy } : {}),
          ...(agreement.approvedAt ? { agreementApprovedAt: agreement.approvedAt } : {}),
        },
      },
    };
  }

  /**
   * FB-3.4 duplicate-billing guard. GSI2 (student scope, same query shape
   * as `findDuplicateInvoice`).
   *
   * Review F4 (owner decision 2026-07-05): agreement amounts are PER-TERM
   * negotiated totals — an agreement prices ONCE per term per student, so
   * ANY non-cancelled/non-written-off invoice carrying this agreementId
   * for this student conflicts, REGARDLESS of billingPeriod label.
   * `billingFrequency` is descriptive payment-plan metadata; installments
   * happen via partial payments against the one per-term invoice.
   *
   * Round-3 fix A (F4 residual): "once per term" holds per version CHAIN,
   * not per version — FB-3.6 versioning mints a NEW agreementId, so the
   * primary match is `inv.agreementChainId === agreementChainId`. The
   * `inv.agreementId === agreementId` equality stays as a belt-and-braces
   * OR for any row lacking a chainId (none exist today — nothing is
   * deployed anywhere — but the OR costs nothing and hardens against
   * hand-written rows). KNOWN residual: the guard is read-then-put, so two
   * CONCURRENT generations can still double-bill (accepted V1 TOCTOU risk;
   * follow-up = conditional per-(chain, student, term) lock row written in
   * the invoice put — epic §3.6 R11 / Appendix C follow-ups).
   *
   * Review F2: pages are read to exhaustion — a single limit-100 page
   * could miss the conflicting row (DDB applies Limit before any
   * filtering; see dynamodb-client.service.ts `query` docstring).
   */
  private async findAgreementPricedFees(
    studentId: string,
    agreementId: string,
    agreementChainId: string,
    agreementType: 'fixed_total' | 'per_student',
    context: RequestContext,
  ): Promise<ReturnType<typeof agreementPricedFees>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const invoices = await this.queryStudentInvoicesExhaustive(
      client,
      studentId,
      undefined,
      undefined,
      undefined,
      false,
      context,
    );

    return agreementPricedFees(invoices, agreementId, agreementChainId, agreementType);
  }

  /**
   * Issue #466 — one page of invoices that holds `limit` matches, not `limit`
   * rows read before filtering: common-utils `queryMatches`, newest first,
   * resuming after the last row returned.
   */
  private queryInvoicesPage(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    indexName: string,
    pkValue: string,
    filter: { expression?: string; values?: Record<string, any>; names?: Record<string, string> },
    limit: number,
    cursor: string | undefined,
    skPrefix = 'INVOICE',
    skPrefixes?: string[],
  ) {
    return queryGSIMatches<InvoiceEntity>(this.dynamoDBClient, client, indexName, pkValue, {
      skPrefix,
      skPrefixes,
      filterExpression: filter.expression,
      expressionAttributeValues: filter.values,
      expressionAttributeNames: filter.names,
      limit,
      cursor,
      scanIndexForward: false,
    });
  }

  /**
   * Review F2 — read a student's GSI2 INVOICE partition to exhaustion.
   * DynamoDB applies `Limit` BEFORE the FilterExpression (see the
   * dynamodb-client.service.ts `query` docstring), so a single limit-100
   * page can return zero matches while matching rows sit deeper in the
   * partition — silent page starvation. Paginate on lastEvaluatedKey
   * (page size 100, hard cap 25 pages); if rows remain past the cap,
   * throw an operational 409 telling staff to review manually — never
   * silently pass.
   */
  private async queryStudentInvoicesExhaustive(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    studentId: string,
    filterExpression: string | undefined,
    expressionAttributeValues: Record<string, any> | undefined,
    expressionAttributeNames: Record<string, string> | undefined,
    scanIndexForward: boolean,
    context: RequestContext,
  ): Promise<InvoiceEntity[]> {
    const gsi2pk = GSIKeyBuilder.studentScope(context.tenantId, studentId);
    const items: InvoiceEntity[] = [];
    let exclusiveStartKey: Record<string, any> | undefined;

    for (let page = 0; page < GSI2_INVOICE_SCAN_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<InvoiceEntity>(
        client,
        'GSI2',
        gsi2pk,
        'INVOICE',
        'begins_with',
        filterExpression,
        expressionAttributeValues,
        expressionAttributeNames,
        GSI2_INVOICE_SCAN_PAGE_SIZE,
        scanIndexForward,
        exclusiveStartKey,
      );
      items.push(...result.items);
      if (!result.lastEvaluatedKey) return items;
      exclusiveStartKey = decodeCursor(result.lastEvaluatedKey);
    }

    throw new ConflictException({
      code: FinanceErrors.INVOICE_SCAN_LIMIT_EXCEEDED,
      message:
        `Student ${studentId} has more than ` +
        `${GSI2_INVOICE_SCAN_MAX_PAGES * GSI2_INVOICE_SCAN_PAGE_SIZE} invoice rows; ` +
        'automated checking stopped at the safety cap. Review the student\'s invoices manually.',
      studentId,
    });
  }

  /**
   * EPIC-FB FB-5.2 — active `sibling`-condition rules for a school. Same
   * GSI1 `DISCOUNT_RULE` + `isActive` query shape as
   * `DiscountRulesService.getApplicableDiscounts` (queried directly so the
   * evaluator carries no extra module wiring). Memoized per request/job on
   * success only — a transient fetch failure returns `[]` (WARN) without
   * memoizing, so one blip can't disable discounts for a whole bulk run.
   *
   * AY scoping (BH-1.4): this fetch returns ALL active sibling rules for the
   * school; the caller (`applySiblingRuleDiscounts`) filters to the rules
   * pinned to the invoice's resolved academic year. Generation carries the AY
   * *label* (`dto.academicYear`, e.g. '2082-83') while rules pin an
   * `academicYearId` UUID; finance resolves the label→id via identity
   * (`resolveAcademicYearId`, a 3-state result) and filters here per outcome:
   * `resolved` → only rules pinned to that year; `not_found` (label is
   * definitively absent) → only UNPINNED rules apply, so stale year-pinned
   * discounts never leak; `unavailable` (identity down) → UNSCOPED matching
   * over all rules (WARN). Only the transient `unavailable` path degrades to
   * unscoped, so a blip never 5xxes generation nor silently all-drops
   * discounts, while a definitive no-match stays correctly year-scoped.
   */
  /**
   * BH-1.4 — resolve the generation AY *label* (`dto.academicYear`, e.g.
   * '2082-83') to the `academicYearId` UUID that sibling-discount rules pin.
   * Academic years are owned by identity; finance resolves over HTTP
   * (`getAcademicYears`), memoized per (school, label).
   *
   * Returns a 3-state {@link AcademicYearResolution} so the caller can treat
   * the three outcomes DIFFERENTLY (BH-1.4 hardening):
   *   - `getAcademicYears` returned `null` (identity unavailable) →
   *     `{ kind: 'unavailable' }`. NOT memoized — retried next invoice.
   *   - returned an array, a year matches → `{ kind: 'resolved', yearId }`.
   *   - returned an array, no year matches (or label absent) →
   *     `{ kind: 'not_found' }` — a DEFINITIVE no-match.
   * Both definitive outcomes (`resolved` / `not_found`) are memoized (identity
   * responded — the answer is stable within the run); `unavailable` is NOT.
   */
  private async resolveAcademicYearId(
    schoolId: string,
    academicYearLabel: string | undefined,
    context: RequestContext,
    memo?: SiblingDiscountMemo,
  ): Promise<AcademicYearResolution> {
    // An absent label is a definitive "no year to scope to" — nothing to
    // resolve, and no identity call needed.
    if (!academicYearLabel) return { kind: 'not_found' };
    const memoKey = `${context.tenantId}#${schoolId}#${academicYearLabel}`;
    const memoized = memo?.academicYearIds.get(memoKey);
    if (memoized) return memoized;

    const years = await this.identityClient.getAcademicYears(schoolId, context);
    if (years === null) {
      // Identity was UNAVAILABLE — transient. Do NOT memoize: a later invoice
      // in the same bulk run must retry rather than inherit the outage.
      return { kind: 'unavailable' };
    }

    // BH-1.4 field-name join — generation carries the AY *label*
    // (dto.academicYear, e.g. '2082-83'), but the enrollment webhook passes
    // `academicYear = params.academicYearId` (a UUID). Match on EITHER the
    // yearId or the name so both callers resolve; identity returns `yearId`,
    // discount rules store the same id under `academicYearId`.
    const wanted = academicYearLabel.trim().toLowerCase();
    const match = years.find(
      (y) => y.yearId === academicYearLabel || y.name.trim().toLowerCase() === wanted,
    );
    const result: AcademicYearResolution = match
      ? { kind: 'resolved', yearId: match.yearId }
      : { kind: 'not_found' };
    // Memoize the DEFINITIVE outcome — identity responded, so the answer is
    // stable for this label within the per-run memo.
    memo?.academicYearIds.set(memoKey, result);
    return result;
  }

  /**
   * The request-level checks the bulk run makes before any student, for the
   * async path to run before it queues a job (review #7 on #760): every fee
   * billable for the year, and a period for every monthly or quarterly fee.
   */
  /**
   * Every label a bill of this year may be stored under: its name, id, short
   * name, and the names its fees carry from before a rename.
   */
  async yearLabels(schoolId: string, asked: string | undefined, context: RequestContext): Promise<string[] | undefined> {
    const years = asked ? await this.identityClient.getAcademicYears?.(schoolId, context) : null;
    if (!asked || !years?.length) return undefined;
    const year = years.find(y => y.yearId === asked || sameYear(y.name, asked) || (!!y.shortName && sameYear(y.shortName, asked)));
    if (!year) return undefined;
    const others = years.filter(y => y.yearId !== year.yearId);
    const labels = [year.name, year.yearId, year.shortName, ...((await this.feeStructuresService.yearLabels?.(schoolId, year.yearId, context)) ?? [])]
      .filter((l): l is string => !!l && !others.some(y => y.yearId === l || sameYear(y.name, l)));
    return [...new Set([asked, ...labels])];
  }

  /**
   * The same bills, each showing the name its year has now. Read side only:
   * what is stored is not changed. A label no year has is traced through the
   * bill's fees.
   */
  async inCurrentYearNames<T extends { academicYear?: string; academicYearId?: string; lineItems?: Array<{ feeStructureId?: string }> }>(
    schoolId: string,
    invoices: T[],
    context: RequestContext,
  ): Promise<T[]> {
    const years = invoices.length ? await this.identityClient.getAcademicYears?.(schoolId, context) : null;
    return nameByCurrentYear(invoices, years, ids => this.feeStructuresService.getByIds(schoolId, ids, context));
  }

  /**
   * The request with its year as the school names it now, and that year's id:
   * the id is which year a bill is for, the name is for reading. A year may be
   * given by name, id, short name, or the label its fees still carry from
   * before a rename. Anything else is refused. Left as sent when identity
   * cannot be read or the school has no years.
   */
  async inBillingYear<T extends { academicYear?: string; feeStructureIds?: string[] }>(
    schoolId: string,
    dto: T,
    context: RequestContext,
  ): Promise<T & { academicYearId?: string }> {
    const label = dto.academicYear;
    // Spec-harness tolerance, as in planAgreementPricing: production always reads years.
    const years = label ? await this.identityClient.getAcademicYears?.(schoolId, context) : null;
    if (!label || !years?.length) return dto;
    const shortNamed = years.filter(y => y.shortName && sameYear(y.shortName, label));
    let year = years.find(y => y.yearId === label)
      ?? years.find(y => sameYear(y.name, label))
      ?? (shortNamed.length === 1 ? shortNamed[0] : undefined);
    if (!year) {
      const fees = dto.feeStructureIds?.length
        ? await this.feeStructuresService.getByIds(schoolId, dto.feeStructureIds, context)
        : [];
      const labelled = fees.find(f => !!f.academicYear && sameYear(f.academicYear, label));
      if (!labelled) {
        throw new BadRequestException({
          code: FinanceErrors.ACADEMIC_YEAR_NOT_FOUND,
          message: `"${label}" is not one of this school's academic years.`,
        });
      }
      year = years.find(y => y.yearId === labelled.academicYearId);
    }
    return year ? { ...dto, academicYear: year.name, academicYearId: year.yearId } : dto;
  }

  /** Fees with no set price take the amount this request sends for them. */
  async atTypedAmounts<T extends FeeStructureEntity>(
    fees: T[],
    request: { feeAmounts?: ReadonlyArray<{ feeStructureId: string; amount: number }>; billingPeriod?: string },
    context: RequestContext,
  ): Promise<T[]> {
    if (!request.feeAmounts?.length && !fees.some((fee) => fee.amountVaries)) return fees;
    return priceVaryingFees(fees, request, await financeFlagOn('finVaryingFees', context.tenantId));
  }

  /** The months the school bills monthly fees; undefined means every month. */
  billedMonths(schoolId: string, context: RequestContext) {
    return readBilledMonths(this.dynamoDBClient, this.tenantSettings, schoolId, context);
  }

  private async assertMonthsBilled(
    schoolId: string,
    fees: ReadonlyArray<{ name: string; frequency?: string }>,
    billingPeriod: string | undefined,
    context: RequestContext,
  ): Promise<void> {
    if (!billingPeriod || !fees.some((fee) => fee.frequency === 'monthly')) return;
    const billed = await this.billedMonths(schoolId, context);
    if (billed) assertMonthlyFeesBilled(fees, billingPeriod, billed);
  }

  async assertBulkRequestBillable(
    schoolId: string,
    dto: { feeStructureIds: string[]; academicYear?: string; billingPeriod?: string; feeAmounts?: Array<{ feeStructureId: string; amount: number }> },
    context: RequestContext,
  ): Promise<void> {
    if (dto.feeStructureIds.length === 0) return;
    const feeStructures = await this.feeStructuresService.getByIds(schoolId, dto.feeStructureIds, context);
    await this.assertBillable(schoolId, feeStructures, dto.academicYear, context);
    assertPeriodForPeriodicFees(feeStructures, dto.billingPeriod);
    await this.assertMonthsBilled(schoolId, feeStructures, dto.billingPeriod, context);
    await this.atTypedAmounts(feeStructures, dto, context);
  }

  private async boundMatch(
    schoolId: string,
    fees: ReadonlyArray<{ feeStructureId: string; academicYear?: string; academicYearId?: string }>,
    context: RequestContext,
  ): Promise<YearBoundMatch> {
    return yearBoundMatch(fees, fees.length ? (await this.identityClient.getAcademicYears(schoolId, context)) ?? [] : []);
  }

  /** The id of the year a label names, or undefined when identity is unavailable or knows no such year. */
  private async academicYearIdOf(
    schoolId: string,
    academicYear: string | undefined,
    context: RequestContext,
    memo?: SiblingDiscountMemo,
  ): Promise<string | undefined> {
    if (!academicYear) return undefined;
    const resolution = await this.resolveAcademicYearId(schoolId, academicYear, context, memo);
    return resolution.kind === 'resolved' ? resolution.yearId : undefined;
  }

  /**
   * `assertFeesBillable`, comparing by year id when a fee's stored label
   * differs from the request's: identity lets a year be renamed, and the fee
   * keeps the id it was created under (review M1 on #741).
   */
  private async assertBillable(
    schoolId: string,
    fees: readonly FeeStructureEntity[],
    academicYear: string | undefined,
    context: RequestContext,
  ): Promise<void> {
    const renamed = !!academicYear && fees.some(
      f => f.academicYearId && f.academicYear && !sameYear(f.academicYear, academicYear),
    );
    if (!renamed) return assertFeesBillable(fees, academicYear);
    const resolution = await this.resolveAcademicYearId(schoolId, academicYear, context);
    assertFeesBillable(fees, academicYear, resolution.kind === 'resolved' ? resolution.yearId : undefined);
  }

  private async fetchActiveSiblingRules(
    schoolId: string,
    context: RequestContext,
    memo?: SiblingDiscountMemo,
  ): Promise<DiscountRuleEntity[]> {
    const memoKey = `${context.tenantId}#${schoolId}`;
    const memoized = memo?.rules.get(memoKey);
    if (memoized) return memoized;

    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
      const result = await this.dynamoDBClient.queryGSI<DiscountRuleEntity>(
        client,
        'GSI1',
        gsi1pk,
        'DISCOUNT_RULE',
        'begins_with',
        'isActive = :isActive',
        { ':isActive': true },
        undefined,
        100,
        false,
      );
      const siblingRules = result.items.filter((r) => ['sibling', 'scholarship', 'staff_child'].includes(r.condition?.type));
      memo?.rules.set(memoKey, siblingRules);
      return siblingRules;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `fetchActiveSiblingRules: rule fetch failed schoolId=${schoolId}: ` +
          `${message.slice(0, 200)} — no sibling discount this call`,
      );
      return [];
    }
  }

  /**
   * EPIC-FB FB-5.2 (live finding L5) — auto-apply `sibling` discount rules
   * to the STANDARD line items of one invoice, in place. Runs AFTER
   * `planAgreementPricing` partitioned the request and BEFORE totals
   * aggregation, on the standard lines only — agreement replacement lines
   * and operator custom lines are appended afterwards and are never
   * touched.
   *
   * Precedence (epic §3.3: agreement > discount rule > manual discount):
   *   - Agreement-covered feeTypes are exempt by construction — their
   *     standard lines were suppressed before this runs.
   *   - A matching rule ADDS to any operator-supplied manual discount on
   *     the line, both priced on the pro-rated base and together capped at
   *     it (owner decision 2026-11-12, FIN-2.4; this replaced "rule
   *     replaces manual"). Pinned by spec.
   *
   * Rule selection per line: `count >= minSiblings` (count includes the
   * subject student — see SiblingCountResolver) AND
   * `feeType ∈ applicableFeeTypes`. Multiple matches: highest `priority`
   * value wins, ties broken by lowest discountRuleId for determinism.
   *
   * Math: percentage → (pro-rated base)×value/100; fixed → value per line.
   * `maxDiscountAmount` caps PER LINE — a per-invoice cap would make the
   * result depend on line ordering; per-line keeps every line figure
   * self-contained like the rest of the line math. The discount is also
   * clamped to the line subtotal so a fixed rule larger than the line
   * floors it at 0 instead of going negative. Tax is recomputed with the
   * existing discount-before-tax per-line formula, so the discount
   * participates in after-discount tax exactly like a manual discount.
   *
   * Graceful degrade: any unexpected failure logs WARN and leaves every
   * line untouched — sibling discounts must never 5xx generation. Zero
   * sibling rules → zero mutations and zero family lookups (golden
   * contract: no-rule output stays byte-identical).
   */
  private async applySiblingRuleDiscounts(
    schoolId: string,
    studentId: string,
    lineItems: InvoiceLineItemData[],
    billableFeeStructures: Array<{ feeStructureId: string; feeType?: string }>,
    academicYearLabel: string | undefined,
    context: RequestContext,
    memo?: SiblingDiscountMemo,
  ): Promise<void> {
    // Spec-harness tolerance only (see constructor note) — Nest DI always
    // wires the resolver in production.
    if (!this.siblingCountResolver) return;
    if (lineItems.length === 0) return;

    try {
      const allRules = await this.fetchActiveSiblingRules(schoolId, context, memo);
      if (allRules.length === 0) return;

      // BH-1.4 — scope to the invoice's academic year. Resolve the AY label →
      // yearId and switch on the 3-state outcome (money-correctness pivot):
      //   - resolved   → keep ONLY rules pinned to that year (correct scoping).
      //   - not_found  → identity DEFINITIVELY has no matching year, so a
      //     year-pinned rule must NOT fire. Sibling rules are all year-pinned
      //     (academicYearId is required), so filtering to `!academicYearId`
      //     yields zero rules → no sibling discount. WARN once.
      //   - unavailable → identity is DOWN (transient). Degrade to UNSCOPED
      //     (all active sibling rules) so a genuine outage doesn't drop
      //     discounts; NOT memoized, so later invoices retry.
      const ayResolution = await this.resolveAcademicYearId(
        schoolId,
        academicYearLabel,
        context,
        memo,
      );
      let rules: DiscountRuleEntity[];
      switch (ayResolution.kind) {
        case 'resolved':
          rules = allRules.filter((r) => r.academicYearId === ayResolution.yearId);
          break;
        case 'not_found':
          rules = allRules.filter((r) => !r.academicYearId);
          if (rules.length === 0) {
            this.logger.warn(
              `applySiblingRuleDiscounts: AY label '${academicYearLabel ?? '(none)'}' not found ` +
                `for schoolId=${schoolId}; year-pinned sibling rules not applied (no discount)`,
            );
          }
          break;
        case 'unavailable':
          this.logger.warn(
            `applySiblingRuleDiscounts: identity unavailable resolving AY '${academicYearLabel ?? '(none)'}' ` +
              `for schoolId=${schoolId}; sibling discounts unscoped for this generation`,
          );
          rules = allRules;
          break;
      }
      if (rules.length === 0) return;

      // Named-student rules (scholarship, staff child) match on the student; only
      // sibling rules need the family lookup, so a school with none makes no call.
      const named = rules.filter((r) => r.condition.type !== 'sibling' && (r.condition.studentIds ?? []).includes(studentId));
      const siblingRules = rules.filter((r) => r.condition.type === 'sibling');
      const count = siblingRules.length
        ? await this.siblingCountResolver.getActiveSiblingCount(studentId, schoolId, context, memo?.counts)
        : 0;
      const matching = [...named, ...siblingRules.filter((r) => count >= (r.condition.minSiblings ?? 2))];
      if (matching.length === 0) return;

      matching.sort(
        (a, b) =>
          b.priority - a.priority || a.discountRuleId.localeCompare(b.discountRuleId),
      );

      // Resolve feeType from the already-fetched fee structures — synthetic
      // ids (custom / agreement lines) resolve to nothing and never match.
      const feeTypeById = new Map<string, string | undefined>(
        billableFeeStructures.map((fs) => [fs.feeStructureId, fs.feeType]),
      );

      for (const li of lineItems) {
        if (li.isCustom || li.agreementId) continue;
        const feeType = feeTypeById.get(li.feeStructureId);
        if (!feeType) continue;
        const rule = matching.find((r) =>
          (r.applicableFeeTypes as string[]).includes(feeType),
        );
        if (!rule) continue;

        // F-09 (owner decision 2026-11-12): pro-rating lowers the base the rule
        // is priced on and stays on the line; the rule adds to any operator
        // discount, and the two together never exceed the pro-rated base.
        const base = li.amount * li.quantity;
        const proRate = Math.min(li.proRateDiscount ?? 0, base);
        const proRatedBase = base - proRate;
        const manual = Math.max(0, (li.discount ?? 0) - proRate);
        const raw = rule.type === 'percentage' ? (proRatedBase * rule.value) / 100 : rule.value;
        const capped =
          rule.maxDiscountAmount !== undefined && rule.maxDiscountAmount !== null
            ? Math.min(raw, rule.maxDiscountAmount)
            : raw;
        // The standard path's money math, so the same discount gives the same
        // tax and total whether a rule or an operator set it (review L2).
        const discount = roundMoney(proRate + Math.min(manual + capped, proRatedBase));
        const afterDiscount = subMoney(base, discount);
        const taxAmount = afterDiscount > 0 ? roundMoney((afterDiscount * li.taxRate) / 100) : 0;

        li.discount = discount;
        li.discountReason = [`${rule.condition.type === 'sibling' ? 'sibling_discount' : `${rule.condition.type}_discount`}:${rule.name}`, li.discountReason].filter(Boolean).join('; ');
        li.discountRuleId = rule.discountRuleId;
        li.taxAmount = taxAmount;
        li.total = addMoney(afterDiscount, taxAmount);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `applySiblingRuleDiscounts: degraded (no rule discount applied) ` +
          `schoolId=${schoolId} studentId=${studentId}: ${message.slice(0, 200)}`,
      );
    }
  }

  /**
   * Writes a new invoice in ONE `TransactWriteItems` with the rows that must
   * commit with it or not at all:
   *   - an agreement-priced invoice's per-term lock (BH-1.1), first, with
   *     `attribute_not_exists`: two concurrent generations for the same
   *     (school, student, agreement chain) cannot both bill the term; the
   *     loser's cancellation is the same 409 AGREEMENT_ACTIVE the read-time
   *     guard throws;
   *   - the invoice-number claim (F-10.5), with `attribute_not_exists`: a
   *     number in use at the school cancels the write as 409
   *     DUPLICATE_INVOICE_NUMBER. Claimed in the same transaction so a failed
   *     or retried invoice write never leaves an orphan claim (review #1);
   *   - the invoice;
   *   - for a bypass of an active agreement, the queryable
   *     `finance.agreement.bypassed` audit row (BH-1.2/1.3), so the riskiest
   *     override is never CloudWatch-only.
   * Any other cancellation (throughput, a transaction conflict) is rethrown
   * as is, so the bulk worker's retry applies and a retry writes everything
   * or nothing again.
   */
  /**
   * Siblings billed under one family agreement share its row (the agreement
   * ConditionCheck), so two of their transactions in one bulk batch can
   * cancel each other with TransactionConflict. A cancellation whose reasons
   * are only conflicts wrote nothing and is retried, up to 3 attempts with
   * jitter; any other cancellation is thrown at once.
   */
  private async transactWriteRetryingConflicts(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    items: NonNullable<TransactWriteCommandInput['TransactItems']>,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.dynamoDBClient.transactWrite(client, items);
        return;
      } catch (error) {
        if (attempt >= TRANSACTION_CONFLICT_ATTEMPTS || !onlyTransactionConflicts(error as Parameters<typeof onlyTransactionConflicts>[0])) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt + Math.floor(Math.random() * 100)));
      }
    }
  }

  private async persistInvoice(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    entity: InvoiceEntity,
    write: {
      agreementPlan: AgreementPricingPlan | null;
      bypassMarker: AgreementBypassMarker | null;
      context: RequestContext;
      /** The billed fees' families; a claim is per family, not per id. */
      families?: FeeFamilies;
      /** The fees billed, to claim each annual or one-time one for its year. */
      feeStructures?: ReadonlyArray<{ feeStructureId: string; frequency?: string; academicYearId?: string }>;
    },
  ): Promise<void> {
    const { agreementPlan, bypassMarker, context } = write;
    const table = this.dynamoDBClient.getTableName();
    const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [];

    // Review #4 on #761: the period guard reads, then writes, so concurrent
    // creates with different idempotency keys could each pass it. One claim
    // per (student, fee family, period) commits with the invoice; a cancel or
    // write-off releases it, so a corrected re-bill is possible.
    const claimed = new Map<string, string>();
    const claimPeriodKey = claimPeriodKeyOf(entity);
    if (claimPeriodKey) {
      // A charge-only bill has nothing but its charges to claim; beside a fee,
      // the fee's claim guards the bill.
      const chargeOnly = (entity.lineItems ?? []).every(li => li.isCustom);
      for (const li of entity.lineItems ?? []) {
        if (li.agreementId || (li.isCustom && !chargeOnly)) continue;
        const key = EntityKeyBuilder.invoicePeriodClaim(
          entity.schoolId,
          entity.studentId,
          periodClaimFeeId(li.feeStructureId, write.families),
          periodClaimPeriod(claimPeriodKey, !!entity.enrollmentId, entity.academicYear),
        );
        if (!claimed.has(key)) claimed.set(key, li.feeStructureId);
      }
      // An agreement invoice claims the fees it replaces under the same keys
      // a catalog or override invoice would, so the two cannot both commit
      // for one period (an override racing the agreement invoice).
      for (const feeStructureId of agreementPlan?.suppressedFeeStructureIds ?? []) {
        const key = EntityKeyBuilder.invoicePeriodClaim(
          entity.schoolId,
          entity.studentId,
          periodClaimFeeId(feeStructureId, write.families),
          periodClaimPeriod(claimPeriodKey, !!entity.enrollmentId, entity.academicYear),
        );
        if (!claimed.has(key)) claimed.set(key, feeStructureId);
      }
    }
    // A yearly fee is claimed for the year too: two requests under different
    // periods, or none, would otherwise each pass the read-then-write guard.
    // Not the fees an agreement replaces: it prices one over several bills.
    const yearly = new Map((write.feeStructures ?? []).filter(isYearly).map(fee => [fee.feeStructureId, fee]));
    for (const li of entity.lineItems ?? []) {
      const fee = li.isCustom || li.agreementId ? undefined : yearly.get(li.feeStructureId);
      const period = fee && yearlyClaimPeriod(fee, entity.academicYear);
      if (!period) continue;
      const key = EntityKeyBuilder.invoicePeriodClaim(
        entity.schoolId, entity.studentId, periodClaimFeeId(li.feeStructureId, write.families), period,
      );
      if (!claimed.has(key)) claimed.set(key, li.feeStructureId);
    }
    const periodClaimKeys = [...claimed.keys()];
    if (periodClaimKeys.length > 0) entity.periodClaimKeys = periodClaimKeys;

    // FIN-AG.5 — a fixed total locks the whole term on the chain key; a
    // per-student agreement locks each fee type it prices and checks that no
    // legacy chain-wide lock is held.
    let lockCount = 0;
    if (agreementPlan) {
      const lockData = {
        agreementChainId: agreementPlan.agreementChainId,
        agreementId: agreementPlan.agreementId,
        effectiveTo: agreementPlan.agreementEffectiveTo,
      };
      const locks = agreementPlan.lockFeeTypes
        ? agreementPlan.lockFeeTypes.map((feeType) =>
            createAgreementTermLockEntity(context.tenantId, entity.schoolId, entity.studentId, { ...lockData, feeType }, context.userId))
        : [createAgreementTermLockEntity(context.tenantId, entity.schoolId, entity.studentId, lockData, context.userId)];
      for (const lock of locks) {
        items.push({
          Put: { TableName: table, Item: lock as unknown as Record<string, unknown>, ConditionExpression: 'attribute_not_exists(entityKey)' },
        });
      }
      if (agreementPlan.lockFeeTypes) {
        items.push({
          ConditionCheck: {
            TableName: table,
            Key: {
              tenantId: entity.tenantId,
              entityKey: EntityKeyBuilder.agreementTermLock(entity.schoolId, entity.studentId, agreementPlan.agreementChainId),
            },
            ...(agreementPlan.legacyChainLockAgreementId
              ? {
                  ConditionExpression: 'attribute_not_exists(entityKey) OR agreementId = :legacyAgreementId',
                  ExpressionAttributeValues: { ':legacyAgreementId': agreementPlan.legacyChainLockAgreementId },
                }
              : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
          },
        });
        entity.agreementLockKeys = locks.map((l) => l.entityKey);
      }
      lockCount = items.length;
    }
    // The agreement row must still be the one that priced this invoice: an
    // edit, re-version, end or cancel committed since the read changes its
    // version, status, end date or pricesUntil, and the bill is refused.
    const agreementCheckIndex = agreementPlan ? items.length : -1;
    if (agreementPlan) {
      items.push({
        ConditionCheck: {
          TableName: table,
          Key: { tenantId: entity.tenantId, entityKey: EntityKeyBuilder.agreement(entity.schoolId, agreementPlan.agreementId) },
          ConditionExpression: 'version = :agreementVersion AND #agreementStatus = :agreementStatus AND effectiveTo = :agreementEffectiveTo'
            + (agreementPlan.agreementPricesUntil ? ' AND pricesUntil = :agreementPricesUntil' : ' AND attribute_not_exists(pricesUntil)'),
          ExpressionAttributeNames: { '#agreementStatus': 'status' },
          ExpressionAttributeValues: {
            ':agreementVersion': agreementPlan.agreementVersion,
            ':agreementStatus': agreementPlan.agreementStatus,
            ':agreementEffectiveTo': agreementPlan.agreementEffectiveTo,
            ...(agreementPlan.agreementPricesUntil ? { ':agreementPricesUntil': agreementPlan.agreementPricesUntil } : {}),
          },
        },
      });
    }
    const claimIndex = items.length;
    items.push({
      Put: {
        TableName: table,
        Item: {
          tenantId: entity.tenantId,
          entityKey: EntityKeyBuilder.invoiceNumber(entity.schoolId, entity.invoiceNumber),
          entityType: 'INVOICE_NUMBER',
          invoiceId: entity.invoiceId,
          createdAt: entity.createdAt,
        },
        ConditionExpression: 'attribute_not_exists(entityKey)',
      },
    });
    const periodClaimStart = items.length;
    for (const key of periodClaimKeys) {
      items.push({
        Put: {
          TableName: table,
          Item: { tenantId: entity.tenantId, entityKey: key, entityType: 'INVOICE_PERIOD', invoiceId: entity.invoiceId, createdAt: entity.createdAt },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
    }
    items.push({ Put: { TableName: table, Item: entity as unknown as Record<string, unknown> } });
    // The request's idempotency claim records that this invoice committed,
    // so a retry that finds the claim stale does not write a second one; and
    // if another request took the claim over, this one writes nothing.
    const idempotencyIndex = context.idempotencyClaim ? items.length : -1;
    if (context.idempotencyClaim) {
      items.push({
        Update: {
          TableName: table,
          Key: { tenantId: entity.tenantId, entityKey: context.idempotencyClaim.entityKey },
          UpdateExpression: 'SET committedResourceId = :id, committedAt = :at',
          ConditionExpression: '#status = :pending AND claimedAt = :claimedAt',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':id': entity.invoiceId,
            ':at': entity.createdAt,
            ':pending': 'pending',
            ':claimedAt': context.idempotencyClaim.claimedAt,
          },
        },
      });
    }
    if (bypassMarker && this.financeAuditService) {
      items.push(
        this.financeAuditService.buildAuditEventTransactItem(
          'finance.agreement.bypassed',
          {
            schoolId: entity.schoolId,
            studentId: entity.studentId,
            invoiceId: entity.invoiceId,
            metadata: {
              agreementId: bypassMarker.agreementId,
              ...(bypassMarker.agreementTitle ? { agreementTitle: bypassMarker.agreementTitle } : {}),
              requestedFeeStructureIds: bypassMarker.requestedFeeStructureIds,
              ...(bypassMarker.overrideReason ? { overrideReason: bypassMarker.overrideReason } : {}),
            },
          },
          context,
        ),
      );
    }
    if (bypassMarker) {
      items.push({
        Put: {
          TableName: table,
          Item: this.agreementOverrideAudit(bypassMarker, entity.schoolId, entity.studentId, entity.invoiceId, context) as unknown as Record<string, unknown>,
        },
      });
    }

    try {
      await this.transactWriteRetryingConflicts(client, items);
    } catch (error: any) {
      if (error?.name !== 'TransactionCanceledException') throw error;
      const reasons: Array<{ Code?: string }> = error.CancellationReasons ?? [];
      if (agreementPlan && reasons.slice(0, lockCount).some((r) => r?.Code === 'ConditionalCheckFailed')) {
        throw new ConflictException({
          code: FinanceErrors.AGREEMENT_ACTIVE,
          message:
            'This agreement already priced an invoice this term; agreements bill once per term. ' +
            'Pass overrideAgreement to bill standard fees anyway.',
          agreementId: agreementPlan.agreementId,
          coveredFeeTypes: agreementPlan.coveredFeeTypes,
        });
      }
      if (agreementCheckIndex >= 0 && reasons[agreementCheckIndex]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({
          code: FinanceErrors.AGREEMENT_CHANGED_DURING_BILLING,
          message: 'The agreement that priced this bill changed while it was being written; nothing was written. Try again to bill at its current terms.',
          agreementId: agreementPlan!.agreementId,
        });
      }
      if (idempotencyIndex >= 0 && reasons[idempotencyIndex]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({
          code: 'IDEMPOTENCY_REQUEST_IN_FLIGHT',
          message: 'Another request with this Idempotency-Key took it over; nothing was written.',
        });
      }
      const periodHit = periodClaimKeys.findIndex((_, i) => reasons[periodClaimStart + i]?.Code === 'ConditionalCheckFailed');
      if (periodHit >= 0) {
        const message =
          `This student and fee are already billed, or being billed, for this period or year; nothing was written. `
          + `Refresh to see it.`;
        throw new ConflictException({ code: 'DUPLICATE_PERIOD', message, feeStructureIds: [claimed.get(periodClaimKeys[periodHit])!] });
      }
      if (reasons[claimIndex]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({
          code: FinanceErrors.DUPLICATE_INVOICE_NUMBER,
          message: `Invoice number ${entity.invoiceNumber} is already in use at this school; nothing was written`,
          params: { invoiceNumber: entity.invoiceNumber },
        });
      }
      throw error;
    }
  }

  /**
   * EPIC-FB BH-1.1 (epic §3.6 R11) — release the per-term lock when an
   * agreement-priced invoice ends its financial life (→ cancelled /
   * written_off). `persistInvoice` writes the
   * `AGREEMENT_TERM_LOCK#{schoolId}#{studentId}#{agreementChainId}` row with
   * `attribute_not_exists(entityKey)` but never deleted it; the read-guard
   * (`findExistingAgreementInvoice`) treats cancelled/written_off as DEAD
   * and ALLOWS re-billing, so a legitimate re-bill after cancel would pass the
   * read-guard then fail the lock Put's condition → spurious 409
   * AGREEMENT_ACTIVE until the TTL (up to a year). Deleting the lock on the
   * status→dead transition makes the atomic lock agree with the guard it backs.
   *
   * Callers route the invoice status update + this lock Delete through ONE
   * transactWrite so a crash can't orphan the lock. DeleteItem on a missing
   * key is idempotent; callers only pass the lock item when
   * `invoice.agreementChainId` is present, so standard invoices skip it
   * entirely (bare updateItem, byte-identical to the pre-fix path).
   */
  private agreementLockDeleteItems(
    invoice: InvoiceEntity,
  ): NonNullable<TransactWriteCommandInput['TransactItems']> {
    if (!invoice.agreementChainId) return [];
    const keys = invoice.agreementLockKeys?.length
      ? invoice.agreementLockKeys
      : [EntityKeyBuilder.agreementTermLock(invoice.schoolId, invoice.studentId, invoice.agreementChainId)];
    return keys.map((entityKey) => ({
      Delete: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: invoice.tenantId, entityKey },
      },
    }));
  }

  /** Deletes of the period claims an invoice wrote, for the transaction that ends it. */
  private periodClaimDeleteItems(
    invoice: InvoiceEntity,
  ): NonNullable<TransactWriteCommandInput['TransactItems']> {
    return (invoice.periodClaimKeys ?? []).map(key => ({
      Delete: { TableName: this.dynamoDBClient.getTableName(), Key: { tenantId: invoice.tenantId, entityKey: key } },
    }));
  }

  /** A status transition into cancelled / written_off ends an invoice's financial life. */
  private isDeadStatus(status: string): boolean {
    return AGREEMENT_GUARD_DEAD_STATUSES.has(status);
  }

  /**
   * Everything `generate()` decides before it writes: the fee structures, the
   * agreement partition, the lines and totals, and each guard's verdict.
   *
   * In `generate` mode each failed guard throws exactly what generation has
   * always thrown, at the same point. In `preview` mode the same guards run in
   * the same order and are returned as `blockers` instead, so a preview is the
   * bill: there is one implementation, not two that can drift.
   *
   * Input errors (unknown fee structure, a receivable ad-hoc line) throw in
   * both modes: they are a bad request, not a reason the invoice is refused.
   */
  private async planInvoice(
    schoolId: string,
    dto: GenerateInvoiceInput,
    context: RequestContext,
    mode: 'generate' | 'preview',
    agreementMemo?: AgreementResolutionMemo,
    siblingMemo?: SiblingDiscountMemo,
    opts: InvoicePlanOptions = {},
  ): Promise<InvoicePlan> {
    assertNoReceivableLines(dto.customLineItems);
    // A preview refuses an unexplained override too, so it never shows a bill generation would reject.
    assertOverrideReason(dto);

    const blockers: InvoiceBlocker[] = [];
    const notices: InvoiceNotice[] = [];
    const block = (blocker: InvoiceBlocker, error: Error): void => {
      if (mode === 'generate') throw error;
      blockers.push(blocker);
    };

    // 1. Fetch fee structures
    const requestedIds = new Set(dto.feeStructureIds);
    const loadedFees = opts.feeStructures
      ? opts.feeStructures.filter(fs => requestedIds.has(fs.feeStructureId))
      : await this.feeStructuresService.getByIds(schoolId, dto.feeStructureIds, context);

    if (loadedFees.length !== dto.feeStructureIds.length) {
      const foundIds = new Set(loadedFees.map(f => f.feeStructureId));
      const missing = dto.feeStructureIds.filter(id => !foundIds.has(id));
      throw new NotFoundException(`Fee structures not found: ${missing.join(', ')}`);
    }
    await this.assertBillable(schoolId, loadedFees, dto.academicYear, context);
    assertPeriodForPeriodicFees(loadedFees, dto.billingPeriod);
    await this.assertMonthsBilled(schoolId, loadedFees, dto.billingPeriod, context);
    const feeStructures = await this.atTypedAmounts(await this.pricesInForce(schoolId, loadedFees, dto, context), dto, context);
    const rangeOf = dto.billingPeriod ? await this.periodRangeResolver(schoolId, dto.academicYear, feeStructures, context) : undefined;

    // 1a. Opt-in fees (#1589) bill only a student assigned on the billing
    // date. Checked whether or not the grade is named: the grade override
    // does not reach an opt-in fee.
    const optInFees = feeStructures.filter(isOptInFee);
    let assignedFeeIds: ReadonlySet<string> = NO_ASSIGNED_FEES;
    if (optInFees.length > 0) {
      assignedFeeIds = opts.assignedFeeIds ?? await this.assignedOptInFeeIds(
        schoolId, dto.studentId, optInFees, dto.issuedDate || await this.schoolToday(context), context,
        await this.stayPeriodFor(schoolId, dto, optInFees, context),
      );
      const unassigned = optInFees.filter(fs => !assignedFeeIds.has(fs.feeStructureId));
      if (unassigned.length > 0) {
        const message = notAssignedMessage(unassigned);
        const feeStructureIds = unassigned.map(fs => fs.feeStructureId);
        block(
          { code: 'FEE_NOT_ASSIGNED', message, feeStructureIds },
          new BadRequestException({ code: FinanceErrors.FEE_NOT_ASSIGNED, message, feeStructureIds }),
        );
        const unassignedIds = new Set(feeStructureIds);
        for (let i = feeStructures.length - 1; i >= 0; i--) {
          if (unassignedIds.has(feeStructures[i].feeStructureId)) feeStructures.splice(i, 1);
        }
        dto = { ...dto, feeStructureIds: dto.feeStructureIds.filter(id => !unassignedIds.has(id)) };
      }
    }

    // 1b. Applicability. Checked only when the caller names the student's
    // grade (`dto.gradeLevel`); omitting it is the admin override that bills
    // the fees as requested. When it is checked, a fee limited to some
    // enrollment types must include the student's (an unknown type passes,
    // as an unknown grade does). Enrollment-triggered invoices are exempt from
    // the enrollment-type check: the webhook already chose fees by the event's
    // own enrollment type.
    if (dto.gradeLevel) {
      const enrollmentType = dto.enrollmentId
        ? null
        : await this.resolveEnrollmentTypeForCheck(schoolId, dto, feeStructures, context, opts);
      const excluded = partitionFeesForStudent(feeStructures, {
        gradeLevel: dto.gradeLevel,
        enrollmentType,
        assignedFeeIds,
      }).excluded.filter(e => e.reason !== 'not_assigned');
      if (excluded.length > 0) {
        const first = excluded[0];
        const message = notApplicableMessage(first.fee, first.reason, dto.gradeLevel, enrollmentType);
        block(
          {
            code: 'NOT_APPLICABLE',
            message,
            feeStructureIds: excluded.map(e => e.fee.feeStructureId),
          },
          new BadRequestException(message),
        );
      }
    }

    // A fee counts as already billed under any id of its family (copies,
    // retired copies, versions). Read once per request, and only when a
    // duplicate guard runs.
    let familiesRead: Promise<FeeFamilies> | undefined;
    const families = (): Promise<FeeFamilies> =>
      opts.families
        ? Promise.resolve(opts.families)
        : (familiesRead ??= this.feeStructuresService.getFeeFamilies(schoolId, feeStructures, context));

    // #1553 (W1C-2.4): one-time and annual fee guards run for enrollment-triggered
    // invoices too (an admission/annual fee already billed via bulk or manual
    // invoice must not be billed a second time by the enrollment webhook).
    const checkOneTimeAndAnnual = !opts.duplicatesChecked;
    const checkDuplicates = !dto.enrollmentId && !opts.duplicatesChecked;
    let scanned: Promise<InvoiceEntity[]> | undefined;
    const studentInvoices = (): Promise<InvoiceEntity[]> => (scanned ??= this.scanStudentInvoices(schoolId, dto.studentId, context));

    // 1c. Prevent duplicate one-time fee invoices (#553 structured blocker; #1553 runs on enrollment invoices too)
    if (checkOneTimeAndAnnual) {
      const oneTimeFees = feeStructures.filter(fs => fs.frequency === 'one_time' && billedOnce(fs));
      const existingInvoices = oneTimeFees.length > 0 && dto.academicYear ? await studentInvoices() : [];
      if (oneTimeFees.length > 0 && dto.academicYear && existingInvoices.length > 0) {
        // Every invoice of the student, not a page filtered by label: one
        // stamped with the year id (before FIN-2.11) is in the year too.
        const billed = findBilledOneTimeFees(
          existingInvoices,
          oneTimeFees.map(fs => fs.feeStructureId),
          dto.academicYear,
          await families(),
          await this.academicYearIdOf(schoolId, dto.academicYear, context, siblingMemo),
          await this.boundMatch(schoolId, oneTimeFees, context),
        );
        const duplicateFees = oneTimeFees.filter(fs => billed.has(fs.feeStructureId));
        if (duplicateFees.length > 0) {
          const message =
            `Duplicate one-time fee(s) for this student and academic year: ${duplicateFees.map(f => `"${f.name}" (${f.feeStructureId})`).join(', ')}`;
          const existing = billed.get(duplicateFees[0].feeStructureId)!;
          const blocker: InvoiceBlocker = {
            code: 'DUPLICATE_ONE_TIME',
            message,
            invoiceId: existing.invoiceId,
            invoiceNumber: existing.invoiceNumber,
            feeStructureIds: duplicateFees.map(f => f.feeStructureId),
          };
          block(blocker, new BadRequestException(blocker));
        }
      }
    }

    // 1d. EPIC-FB settled semantics hook (epic §3.3; FB-3.3/FB-3.4) —
    // resolve the student's active agreement on the billing date and
    // partition the requested fee structures. Placed BEFORE the 5a
    // gradeLevel snapshot block (PR-CA convention) so snapshotting runs
    // identically on agreement invoices. `null` plan = standard path,
    // byte-identical output (golden spec).
    // FIN-AG.17 — undefined: the planner takes the school's today.
    const billingDate = dto.issuedDate;
    const decision = await this.planAgreementPricing(
      schoolId,
      dto.studentId,
      billingDate,
      feeStructures,
      dto.overrideAgreement,
      context,
      agreementMemo,
      dto.overrideReason?.trim(),
    );
    const bypassMarker = decision.bypass;
    const agreementPlan = decision.plan;
    // FIN-AG.5 — covered fees the agreement already priced this term are
    // dropped, and the rest of the request still bills. Refused only when
    // nothing is left to bill.
    if (decision.alreadyPriced) {
      const priced = decision.alreadyPriced;
      const droppedIds = new Set(priced.feeStructureIds);
      for (let i = feeStructures.length - 1; i >= 0; i--) {
        if (droppedIds.has(feeStructures[i].feeStructureId)) feeStructures.splice(i, 1);
      }
      dto = { ...dto, feeStructureIds: dto.feeStructureIds.filter((id) => !droppedIds.has(id)) };
      if (feeStructures.length === 0 && (dto.customLineItems ?? []).length === 0) {
        const error = agreementActiveConflict(priced.agreementId, priced.coveredFeeTypes, priced);
        block(
          {
            code: 'AGREEMENT_ACTIVE',
            message: (error.getResponse() as { message: string }).message,
            invoiceId: priced.invoiceId,
            invoiceNumber: priced.invoiceNumber,
          },
          error,
        );
      } else {
        notices.push({
          code: 'ALREADY_PRICED_BY_AGREEMENT',
          message:
            `Invoice ${priced.invoiceNumber} already priced these fees under the family agreement this term, ` +
            'so they are left out of this invoice.',
          feeStructureIds: priced.feeStructureIds,
        });
      }
    }

    // 1e. Prevent re-billing the SAME billing period with any of the same fees.
    //
    // 1c only covers `frequency === 'one_time'` fees, so recurring tuition
    // had no protection on this path: an operator billing students one at a
    // time could issue a second "Kartik" invoice for the same student and
    // never be told. The bulk worker has always run this check (it skips
    // duplicates silently, which is right for a cohort run); here the
    // operator asked for one named invoice, so a duplicate is refused loudly.
    //
    // Runs AFTER the agreement guard above so the more specific
    // AGREEMENT_ACTIVE conflict still wins for agreement-priced students.
    //
    // Scoped by billingPeriod, so `findDuplicateInvoice` is a no-op when the
    // field is blank — the single-invoice form leaves it optional, and
    // leaving it empty forfeits this protection.
    //
    // FIN-AG.6 — an agreement override runs it too: the override bills
    // catalog prices, never the same fee twice.
    //
    // An annual fee's period is the academic year: one the guard counts on
    // any invoice that year, under any billing period (or none), is already
    // billed. Same statuses, code and escape hatch as the period guard. The
    // period check then leaves those fees out, so a preview does not report
    // the same invoice twice.
    // Spec-harness tolerance as in planAgreementPricing: production always
    // wires the resolver, so this always runs there.
    // The bulk preview's `duplicatesChecked` covers the period and annual
    // guards only, so this one runs there too: the run applies it.
    if (this.agreementResolver && dto.academicYear) {
      const invoices = otherChainAgreementInvoices(await studentInvoices(), agreementPlan);
      const priced = invoices.length === 0 ? undefined : findAgreementPricedFee(
        invoices,
        [...feeStructures, ...await this.wholeTermFees(schoolId, invoices, agreementPlan, feeStructures, context)],
        {
          academicYear: dto.academicYear,
          academicYearId: await this.academicYearIdOf(schoolId, dto.academicYear, context, siblingMemo),
          billingPeriod: dto.billingPeriod,
        },
        await families(),
        rangeOf,
        await this.boundMatch(schoolId, feeStructures, context),
      );
      if (priced) {
        const error = feePricedByAgreementError(priced);
        block(
          {
            code: 'FEE_PRICED_BY_AGREEMENT',
            message: (error.getResponse() as { message: string }).message,
            invoiceId: priced.invoice.invoiceId,
            invoiceNumber: priced.invoice.invoiceNumber,
            feeStructureIds: priced.feeStructureIds,
          },
          error,
        );
      }
    }

    const annualBilledIds = new Set<string>();
    if (checkOneTimeAndAnnual && dto.academicYear) {
      const annualFees = feeStructures.filter(fs => fs.frequency === 'annual');
      const existingInvoices = annualFees.length > 0 ? await studentInvoices() : [];
      if (annualFees.length > 0 && existingInvoices.length > 0) {
        const annualBilled = findBilledAnnualFees(
          existingInvoices,
          annualFees.map(fs => fs.feeStructureId),
          dto.academicYear,
          await families(),
          await this.academicYearIdOf(schoolId, dto.academicYear, context, siblingMemo),
          await this.boundMatch(schoolId, annualFees, context),
        );
        const billedAnnual = annualFees.filter(fs => annualBilled.has(fs.feeStructureId));
        if (billedAnnual.length > 0) {
          const existing = annualBilled.get(billedAnnual[0].feeStructureId)!;
          const message =
            `An active invoice (${existing.invoiceNumber}) already bills annual fee(s) ` +
            `${billedAnnual.map(fs => `"${fs.name}"`).join(', ')} for academic year ${dto.academicYear}. ` +
            `An annual fee is billed once a year: cancel that invoice first, or leave the fee out.`;
          for (const fs of billedAnnual) annualBilledIds.add(fs.feeStructureId);
          const blocker: InvoiceBlocker = {
            code: 'DUPLICATE_PERIOD',
            message,
            invoiceId: existing.invoiceId,
            invoiceNumber: existing.invoiceNumber,
            feeStructureIds: billedAnnual.map(fs => fs.feeStructureId),
          };
          block(blocker, new ConflictException(blocker));
        }
      }
    }

    if (checkDuplicates && dto.billingPeriod) {
      const duplicate = await this.findDuplicateInvoice(
        schoolId,
        dto.studentId,
        dto.feeStructureIds.filter(id => !annualBilledIds.has(id)),
        dto.billingPeriod,
        context,
        dto.customLineItems,
        await families(),
        rangeOf,
      );
      if (duplicate) {
        const billedNames = feeStructures
          .filter(fs => duplicate.feeStructureIds.includes(fs.feeStructureId))
          .map(fs => `"${fs.name}"`);
        const what = billedNames.length > 0 ? billedNames.join(', ') : 'these charges';
        const message =
          `An active invoice (${duplicate.invoiceNumber}) already bills ${what} for billing period `
            + `"${dto.billingPeriod}". Cancel it first, or bill a different `
            + `period or fee selection.`;
        const blocker: InvoiceBlocker = {
          code: 'DUPLICATE_PERIOD',
          message,
          invoiceId: duplicate.invoiceId,
          invoiceNumber: duplicate.invoiceNumber,
          feeStructureIds: duplicate.feeStructureIds,
        };
        block(blocker, new ConflictException(blocker));
      }
    }

    const oversized = discountsExceedingLine(feeStructures, dto.discounts);
    if (oversized) block(oversized.blocker, oversized.error);

    let proRate: ReadonlyArray<ProRateDiscount> = dto.proRateDiscounts ?? [];
    if (!dto.proRateDiscounts && !dto.enrollmentId) {
      const plan = await this.resolveProRate(schoolId, dto, feeStructures, context);
      for (const refusal of plan.refusals) {
        block(
          { code: 'NOT_APPLICABLE', message: refusal.message, feeStructureIds: refusal.feeStructureIds },
          proRateRefusalError(refusal),
        );
      }
      proRate = plan.discounts;
      notices.push(...plan.notices);
    }

    const built = await this.buildInvoiceLines(
      schoolId,
      dto.studentId,
      feeStructures,
      agreementPlan,
      dto,
      context,
      siblingMemo,
      proRate,
    );

    return { feeStructures, agreementPlan, bypassMarker, built, blockers, notices, families, billingPeriodRange: rangeOf?.(dto.billingPeriod) };
  }

  /**
   * The pro-rating for a mid-year joiner on the paths that are not the
   * enrollment webhook (manual, preview, bulk), from the invoice's academic
   * year, the student's enrollment for that year and the billing period. A
   * read that fails while a flagged fee is billed is a 503, never a full bill.
   * No academic year on the request, or one the school doesn't know, bills in
   * full, as before.
   */
  private async resolveProRate(
    schoolId: string,
    dto: { studentId: string; academicYear?: string; billingPeriod?: string },
    feeStructures: ReadonlyArray<FeeStructureEntity>,
    context: RequestContext,
  ): Promise<ProRatePlan> {
    const joiner = await this.resolveJoinerProRate(schoolId, dto, feeStructures, context);
    const stay = await this.hostelStayDiscounts(schoolId, dto, feeStructures, context);
    if (stay.touched.size === 0) return joiner;
    // A boarder's stay dates are the days the fee is for: they replace the joining-date discount on that fee, even when the stay leaves nothing to discount.
    return { ...joiner, discounts: [...joiner.discounts.filter(d => !stay.touched.has(d.feeStructureId)), ...stay.discounts] };
  }

  private async resolveJoinerProRate(
    schoolId: string,
    dto: { studentId: string; academicYear?: string; billingPeriod?: string },
    feeStructures: ReadonlyArray<FeeStructureEntity>,
    context: RequestContext,
  ): Promise<ProRatePlan> {
    const none: ProRatePlan = { discounts: [], refusals: [], notices: [] };
    if (!needsProRate(feeStructures) || !dto.academicYear) return none;
    const years = await this.identityClient.getAcademicYears(schoolId, context);
    if (!years) throw proRateLookupUnavailable('the school\'s academic years');
    const wanted = dto.academicYear.trim().toLowerCase();
    const year = years.find(y => y.yearId === dto.academicYear || y.name.trim().toLowerCase() === wanted);
    if (!year?.startDate || !year.endDate) {
      this.logger.warn({
        action: 'invoice.pro_rate_skipped',
        schoolId,
        studentId: dto.studentId,
        reason: !year ? 'academic_year_unknown' : 'term_dates_missing',
      });
      return none;
    }
    const enrollment = await this.identityClient.getStudentEnrollmentForYear(
      schoolId, year.yearId, dto.studentId, context,
    );
    if (!enrollment) return none;
    const terms = await this.termsIfTermly(schoolId, year.yearId, feeStructures, context);
    return planProRate(
      feeStructures,
      { startDate: year.startDate, endDate: year.endDate, ...(terms && { terms }) },
      { joinDate: enrollment.entryDate, enrollmentType: enrollment.enrollmentType, entrySource: enrollment.entrySource },
      { kind: 'label', label: dto.billingPeriod },
    );
  }

  /**
   * #1512 — each fee at the price in force on the bill's period (its first
   * day; the bill's date when it names no period), so a price that changes
   * from a date bills the old price before it and the new one from it. Only
   * fees with a `priceSchedule` are touched; the fee's id stays the same.
   */
  private async pricesInForce(
    schoolId: string,
    fees: FeeStructureEntity[],
    dto: { academicYear?: string; billingPeriod?: string; issuedDate?: string },
    context: RequestContext,
  ): Promise<FeeStructureEntity[]> {
    const scheduled = fees.filter(f => f.priceSchedule?.length);
    if (scheduled.length === 0) return fees;
    const billDate = (dto.issuedDate || await this.schoolToday(context)).slice(0, 10);
    let year: ProRateYear | undefined;
    if (dto.billingPeriod?.trim()) {
      const years = await this.identityClient.getAcademicYears(schoolId, context);
      if (!years) throw proRateLookupUnavailable('the school\'s academic years');
      const label = dto.academicYear ?? scheduled[0].academicYear;
      const found = years.find(y => y.yearId === label || sameYear(y.name, label));
      if (found?.startDate && found.endDate) {
        year = { startDate: found.startDate.slice(0, 10), endDate: found.endDate.slice(0, 10) };
        if (scheduled.some(f => f.frequency === 'term')) {
          const terms = await this.identityClient.getTermsForYear(schoolId, found.yearId, context);
          if (!terms) throw proRateLookupUnavailable('the school\'s terms');
          year.terms = terms;
        }
      }
    }
    const on = billDateOf(dto.billingPeriod, billDate, year);
    if (!on && dto.billingPeriod?.trim() && !year) {
      throw new BadRequestException({
        code: FinanceErrors.FEE_PRICE_YEAR_UNKNOWN,
        message:
          `The price of ${scheduled.map(f => `"${f.name}"`).join(', ')} changes on a date, and the academic year ` +
          `"${dto.academicYear ?? scheduled[0].academicYear}" is not one of the school's years with start and end dates, ` +
          'so the period cannot be placed in it. Check the year on the bill, or give the year its dates.',
        params: { feeStructureIds: scheduled.map(f => f.feeStructureId) },
      });
    }
    if (!on) {
      throw new BadRequestException({
        code: FinanceErrors.FEE_PRICE_PERIOD_UNKNOWN,
        message:
          `The price of ${scheduled.map(f => `"${f.name}"`).join(', ')} changes on a date, and "${dto.billingPeriod}" ` +
          'names no month or term of the year. Name the period as a month or term so the right price is billed.',
        params: { feeStructureIds: scheduled.map(f => f.feeStructureId) },
      });
    }
    return fees.map(f => withPriceOn(f, on));
  }

  /**
   * The skipZeroTotal batch test, shared by bulk generation (sync and the
   * async worker) and the bulk preview: custom lines plus each fee at the
   * price in force for the bill's period (#1512), untaxed. The projection is
   * the same for every student in the batch. A fee listed at 0 with a later
   * price is therefore not skipped, and one whose price drops to 0 is. When the
   * price cannot be settled the batch is not skipped: each student's
   * generation refuses with the reason instead.
   */
  async isZeroTotalBatch(
    schoolId: string,
    fees: FeeStructureEntity[],
    dto: { academicYear?: string; billingPeriod?: string; customLineItems?: Array<{ amount: number }> },
    context: RequestContext,
  ): Promise<boolean> {
    const customSum = (dto.customLineItems ?? []).reduce((s, l) => s + (Number(l.amount) || 0), 0);
    let priced: FeeStructureEntity[];
    try {
      priced = await this.pricesInForce(schoolId, fees, dto, context);
    } catch (err) {
      this.logger.warn(`skipZeroTotal: price for the period not settled, batch not skipped: ${(err as Error).message}`);
      return false;
    }
    const feeSum = priced.reduce((s, fs) => s + (Number(fs.amount) || 0), 0);
    return customSum + feeSum === 0;
  }

  /** #1515 — the year's terms, read only when a pro-rated termly fee is billed; a failed read is a 503. */
  private async termsIfTermly(
    schoolId: string,
    yearId: string,
    feeStructures: ReadonlyArray<FeeStructureEntity>,
    context: RequestContext,
  ): Promise<ProRateTerm[] | undefined> {
    if (!feeStructures.some(f => f.proRateOnMidTermEntry && f.frequency === 'term')) return undefined;
    const terms = await this.identityClient.getTermsForYear(schoolId, yearId, context);
    if (!terms) throw proRateLookupUnavailable('the school\'s terms');
    return terms;
  }

  /**
   * The days a billing-period label covers in `academicYear`, with the
   * school's terms, for the duplicate guard. Undefined (labels compared as
   * text, as before) when there is no year, identity cannot be read, or the
   * year has no dates; never throws, the label guard still runs.
   */
  private async periodRangeResolver(
    schoolId: string,
    academicYear: string | undefined,
    fees: ReadonlyArray<{ frequency?: string }>,
    context: RequestContext,
  ): Promise<PeriodRangeOf | undefined> {
    if (!academicYear) return undefined;
    const fallBack = (reason: string): undefined => {
      this.logger.warn({ action: 'invoice.period_range_fallback', schoolId, academicYear, reason });
      return undefined;
    };
    // Only a fee billed per term reads an ordinal label as one of the school's
    // terms; for any other fee "Q1" stays the first quarter of the year.
    const termly = fees.some(f => f.frequency === 'term');
    try {
      const years = await this.identityClient.getAcademicYears(schoolId, context);
      if (!years) return fallBack('academic_years_unavailable');
      const wanted = academicYear.trim().toLowerCase();
      const year = years.find(y => y.yearId === academicYear || y.name.trim().toLowerCase() === wanted);
      if (!year) return fallBack('academic_year_unknown');
      if (!year.startDate || !year.endDate) return fallBack('academic_year_dates_missing');
      const dates = { startDate: year.startDate.slice(0, 10), endDate: year.endDate.slice(0, 10) };
      if (!termly) return (label) => periodRangeOf(label, dates);
      // Without the terms a term label would read as a quarter and miss a term billed before.
      const terms = await this.identityClient.getTermsForYear(schoolId, year.yearId, context);
      if (!terms) return fallBack('terms_unavailable');
      return (label) => periodRangeOf(label, { ...dates, terms });
    } catch (err) {
      return fallBack(err instanceof Error ? err.message : String(err));
    }
  }

  /** The bulk worker's pro-rating: a refusal throws, and the worker records it as a skip. */
  private async proRateOrRefuse(
    schoolId: string,
    dto: { studentId: string; academicYear?: string; billingPeriod?: string },
    feeStructures: ReadonlyArray<FeeStructureEntity>,
    context: RequestContext,
  ): Promise<ProRateDiscount[]> {
    const plan = await this.resolveProRate(schoolId, dto, feeStructures, context);
    if (plan.refusals.length > 0) throw proRateRefusalError(plan.refusals[0]);
    return plan.discounts;
  }

  /**
   * Lines, totals and tax summary for one invoice — steps 2–4 of generation,
   * shared by `generate()`, `generateForBulkWorker()` and the previews so the
   * three cannot price the same student differently.
   */
  private async buildInvoiceLines(
    schoolId: string,
    studentId: string,
    feeStructures: FeeStructureEntity[],
    agreementPlan: AgreementPricingPlan | null,
    dto: {
      discounts?: GenerateInvoiceDto['discounts'];
      customLineItems?: GenerateInvoiceDto['customLineItems'];
      academicYear?: string;
    },
    context: RequestContext,
    siblingMemo?: SiblingDiscountMemo,
    proRate: ReadonlyArray<ProRateDiscount> = [],
  ): Promise<BuiltInvoiceLines> {
    const proRateByFee = new Map(proRate.map(p => [p.feeStructureId, p]));
    const suppressedIdSet = new Set(agreementPlan?.suppressedFeeStructureIds ?? []);
    const billableFeeStructures = agreementPlan
      ? feeStructures.filter(fs => !suppressedIdSet.has(fs.feeStructureId))
      : feeStructures;

    // 2. Build discount map
    const discountMap = new Map<string, { amount: number; reason?: string }>();
    if (dto.discounts) {
      for (const d of dto.discounts) {
        discountMap.set(d.feeStructureId, { amount: d.amount, reason: d.reason });
      }
    }

    // 3. Calculate line items (snapshot fee structure version for immutability)
    const lineItems: InvoiceLineItemData[] = billableFeeStructures.map(fs => {
      const discount = discountMap.get(fs.feeStructureId);
      const proRated = proRateByFee.get(fs.feeStructureId);
      const quantity = 1;
      const subtotal = fs.amount * quantity;
      const proRateAmt = proRated ? Math.min(proRated.amount, subtotal) : 0;
      // Every line figure is whole paisa, so the header sums tie out exactly
      // (F-05: a 0.005 discount used to reach the header as 0.01).
      const discountAmt = roundMoney(proRated
        ? Math.min(subtotal, proRateAmt + (discount?.amount ?? 0))
        : discount?.amount ?? 0);
      const discountReason = [proRated?.reason, discount?.reason].filter(Boolean).join('; ') || undefined;
      const afterDiscount = subMoney(subtotal, discountAmt);
      const taxAmount = afterDiscount > 0 ? roundMoney((afterDiscount * fs.taxRate) / 100) : 0;
      const total = addMoney(afterDiscount, taxAmount);

      return {
        id: uuid(),
        feeStructureId: fs.feeStructureId,
        feeStructureVersion: fs.version,
        feeType: fs.feeType,
        description: fs.name,
        amount: fs.amount,
        quantity,
        discount: discountAmt,
        discountReason,
        ...(proRateAmt > 0 ? { proRateDiscount: proRateAmt } : {}),
        taxRate: fs.taxRate,
        taxType: fs.taxType,
        taxAmount: Math.round(taxAmount * 100) / 100,
        total: Math.round(total * 100) / 100,
      };
    });

    // 3a′. EPIC-FB FB-5.2 — sibling discount rules over the standard lines
    // (agreement/custom lines are appended below and stay exempt —
    // precedence agreement > rule > manual). Runs before totals so the
    // rule discount participates in per-line after-discount tax math.
    await this.applySiblingRuleDiscounts(
      schoolId,
      studentId,
      lineItems,
      billableFeeStructures,
      dto.academicYear,
      context,
      siblingMemo,
    );

    // 3a. EPIC-FB — agreement replacement lines for the suppressed covered
    // structures (before custom lines so operator ad-hoc lines stay last).
    if (agreementPlan) {
      lineItems.push(...agreementPlan.agreementLines);
    }

    // 3b. Operator-supplied ad-hoc lines (Step 2 "Custom line items" in the
    // wizard). Marked `isCustom: true` so consumers skip the fee-structure
    // lookup and render `description` verbatim. No tax, no discount; the
    // operator types the gross amount.
    if (dto.customLineItems && dto.customLineItems.length > 0) {
      lineItems.push(...buildCustomLineItems(dto.customLineItems));
    }

    // 4. Calculate totals
    const subtotal = sumMoney(lineItems, li => li.amount * li.quantity);
    const discountTotal = sumMoney(lineItems, li => li.discount);
    const taxTotal = sumMoney(lineItems, li => li.taxAmount);
    const grandTotal = sumMoney(lineItems, li => li.total);

    // 4b. Compute tax summary grouped by tax type
    const taxGroups = new Map<string, { taxableAmount: number; taxRate: number; taxAmount: number }>();
    for (const li of lineItems) {
      const tt = li.taxType || 'none';
      const existing = taxGroups.get(tt) || { taxableAmount: 0, taxRate: li.taxRate, taxAmount: 0 };
      existing.taxableAmount += (li.amount * li.quantity) - li.discount;
      existing.taxAmount += li.taxAmount;
      taxGroups.set(tt, existing);
    }
    const taxSummary = Array.from(taxGroups.entries()).map(([taxType, data]) => ({
      taxType,
      taxableAmount: Math.round(data.taxableAmount * 100) / 100,
      taxRate: data.taxRate,
      taxAmount: Math.round(data.taxAmount * 100) / 100,
    }));

    return { lineItems, subtotal, discountTotal, taxTotal, grandTotal, taxSummary };
  }

  /**
   * The student's enrollment type for the applicability check in
   * `planInvoice`, or null when it is not needed or not known. Read only when
   * a requested fee is limited by enrollment type.
   */
  private async resolveEnrollmentTypeForCheck(
    schoolId: string,
    dto: { studentId: string; academicYear?: string },
    feeStructures: FeeStructureEntity[],
    context: RequestContext,
    opts: InvoicePlanOptions,
  ): Promise<FeeEnrollmentType | null> {
    if (opts.enrollmentType !== undefined) return opts.enrollmentType;
    if (!feeStructures.some(feeRestrictsEnrollmentType)) return null;
    return this.readStudentEnrollmentType(schoolId, dto.studentId, feeStructures, dto.academicYear, context);
  }

  /**
   * The academic-year id whose enrollments decide `feeStructures`'
   * enrollment-type limits: the id a restricted fee was created against, else
   * the id identity resolves the year label to. Null when neither names one;
   * throws 503 when identity cannot be reached to resolve the label.
   */
  private async resolveEnrollmentYearId(
    schoolId: string,
    feeStructures: FeeStructureEntity[],
    academicYearLabel: string | undefined,
    context: RequestContext,
  ): Promise<string | null> {
    const pinned = feeStructures.find(fs => feeRestrictsEnrollmentType(fs) && fs.academicYearId)?.academicYearId;
    if (pinned) return pinned;
    const resolved = await this.resolveAcademicYearId(schoolId, academicYearLabel, context);
    if (resolved.kind === 'resolved') return resolved.yearId;
    if (resolved.kind === 'unavailable') {
      throw new ServiceUnavailableException({
        code: FinanceErrors.ENROLLMENT_TYPES_UNAVAILABLE,
        message:
          `Could not resolve academic year "${academicYearLabel}" to read the students' ` +
          'enrollment types. Nothing was generated. Retry shortly.',
      });
    }
    this.logger.warn(
      `resolveEnrollmentYearId: academic year "${academicYearLabel ?? '(none)'}" not found for ` +
        `schoolId=${schoolId}; enrollment types are unknown, so enrollment-limited fees apply`,
    );
    return null;
  }

  /** One student's enrollment type for the fees' year, in the fees' vocabulary. */
  private async readStudentEnrollmentType(
    schoolId: string,
    studentId: string,
    feeStructures: FeeStructureEntity[],
    academicYearLabel: string | undefined,
    context: RequestContext,
  ): Promise<FeeEnrollmentType | null> {
    const yearId = await this.resolveEnrollmentYearId(schoolId, feeStructures, academicYearLabel, context);
    if (!yearId) return null;
    const raw = await this.identityClient.getStudentEnrollmentType(schoolId, yearId, studentId, context);
    return toFeeEnrollmentType(raw);
  }

  async generate(
    schoolId: string,
    dto: GenerateInvoiceInput,
    context: RequestContext,
    agreementMemo?: AgreementResolutionMemo,
    siblingMemo?: SiblingDiscountMemo,
    opts?: InvoicePlanOptions,
  ): Promise<Invoice> {
    const { agreementPlan, bypassMarker, built, families, feeStructures: plannedFees, billingPeriodRange } = await this.planInvoice(
      schoolId,
      dto,
      context,
      'generate',
      agreementMemo,
      siblingMemo,
      opts,
    );
    const { lineItems, subtotal, discountTotal, taxTotal, grandTotal, taxSummary } = built;
    // Before any side effect (account, invoice number), not at the write.
    assertNoNegativeAmounts(built);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // 5. Resolve student identity and validate existence
    const contextWithSchool = { ...context, schoolId };
    const studentInfo = await this.identityClient.getStudentInfo(dto.studentId, contextWithSchool, { strict: true });
    // After FIN-1.15 academics answers 404 for a student who is not at this
    // school, so an unconfirmed student is refused as not in school (F-19).
    assertStudentConfirmedInSchool(studentInfo, dto.studentId, schoolId);
    const resolvedStudentName = `${studentInfo.firstName} ${studentInfo.lastName}`.trim();

    // 5a. Sprint A.1 — snapshot gradeLevel at issue time.
    //
    // Resolution order:
    //   1. `dto.gradeLevel`        — admin override (set in fee-discount /
    //                                 mid-year correction flows). Wins.
    //   2. `studentInfo.gradeLevel`— default; capture the student's
    //                                 current grade now. Survives promotion.
    //   3. neither                 — undefined; mark `unresolved` so the
    //                                 listing UI can bucket it separately.
    //
    // The resolution status is the entity-side companion to gradeLevel:
    // `'resolved'` for paths 1 & 2; `'unresolved'` for path 3 (gradeLevel
    // stays undefined so it's sparse on the future GSI14 — Sprint A.3).
    const snapshotGradeLevel: string | undefined =
      dto.gradeLevel || studentInfo.gradeLevel || undefined;
    const gradeLevelResolutionStatus: 'resolved' | 'unresolved' =
      snapshotGradeLevel ? 'resolved' : 'unresolved';
    if (gradeLevelResolutionStatus === 'unresolved') {
      this.logger.warn(
        `generate: gradeLevel unresolved for studentId=${dto.studentId} ` +
          `schoolId=${schoolId} (dto + studentInfo both empty). ` +
          `Invoice will be issued with no gradeLevel snapshot; operator can ` +
          `surface it via the "Unknown" filter bucket.`,
      );
    }

    // 6. Resolve student account
    const account = await this.studentAccountsService.getOrCreate(
      schoolId,
      dto.studentId,
      resolvedStudentName,
      context,
    );

    // 7. Get school name from identity service
    let schoolName = schoolId;
    try {
      const resolvedName = await this.identityClient.getSchoolName(schoolId, context);
      if (resolvedName) schoolName = resolvedName;
    } catch { /* use schoolId as fallback */ }

    // 8. Generate invoice number
    const today = await this.schoolToday(context);
    const invoiceNumber = await this.sequenceService.nextInvoiceNumber(
      client,
      context.tenantId,
      schoolId,
      undefined,
      today,
    );

    const now = new Date().toISOString();
    const issuedDate = dto.issuedDate || today;
    const shouldAutoIssue = dto.autoIssue === true;

    // 8a. Resolve tenant currency (Sprint C2.T1).
    // Cached per-tenant 5min in TenantSettingsService — bulk-generate paths
    // pay one HTTP hop, not N.
    const currency = await this.tenantSettings.getCurrency(context);

    // 9. Create invoice entity
    const entity = createInvoiceEntity(
      context.tenantId,
      schoolId,
      {
        invoiceNumber,
        studentAccountId: account.accountId,
        studentId: account.studentId,
        studentName: resolvedStudentName,
        schoolName,
        academicYear: dto.academicYear,
        academicYearId: dto.academicYearId,
        billingPeriod: dto.billingPeriod,
        billingPeriodRange,
        lineItems,
        subtotal: Math.round(subtotal * 100) / 100,
        taxTotal: Math.round(taxTotal * 100) / 100,
        discountTotal: Math.round(discountTotal * 100) / 100,
        grandTotal: Math.round(grandTotal * 100) / 100,
        dueDate: this.resolveDueDate(dto.dueDate, plannedFees, issuedDate),
        issuedDate,
        status: 'draft',
        notes: dto.notes,
        taxSummary,
        enrollmentId: dto.enrollmentId,
        gradeLevel: snapshotGradeLevel,
        gradeLevelResolutionStatus,
        includeBalanceBroughtForward: dto.includeBalanceBroughtForward,
        ...(agreementPlan
          ? {
              feeOverrideMode: 'agreement' as const,
              agreementId: agreementPlan.agreementId,
              agreementVersion: agreementPlan.agreementVersion,
              agreementChainId: agreementPlan.agreementChainId,
              ...agreementPlan.provenance,
            }
          : {}),
        statusHistory: [],
        currency,
      },
      context.userId,
    );

    await this.persistInvoice(client, entity, {
      agreementPlan,
      bypassMarker,
      context,
      families: entity.billingPeriodKey || plannedFees.some(isYearly) ? await families() : undefined,
      feeStructures: plannedFees,
    });

    this.eventsService.publishInvoiceGenerated(
      context.tenantId,
      schoolId,
      entity.invoiceId,
      invoiceNumber,
      account.studentId,
      entity.grandTotal,
    ).catch(err => this.logger.error(`Failed to publish InvoiceGenerated: ${err.message}`));

    // The invoice is always saved as a draft. Auto-issue then goes through
    // `issue()`, whose status flip and ledger debit are one transaction: a
    // failure leaves a draft, never an issued invoice the balance omits.
    if (shouldAutoIssue) {
      return this.issueDraft(entity, context);
    }

    return invoiceEntityToDto(entity);
  }

  /**
   * The fees an earlier invoice already claimed for this student and billing
   * period. The enrollment webhook bills only the rest, so a student enrolled
   * again in the same year is billed for what the first enrollment did not
   * bill, and the whole invoice is not refused over the rest.
   */
  async feesClaimedForPeriod(
    schoolId: string,
    studentId: string,
    feeStructures: FeeStructureEntity[],
    billingPeriod: string,
    claim: { enrollmentInvoice: boolean; academicYear?: string },
    context: RequestContext,
  ): Promise<Set<string>> {
    const labelKey = normaliseBillingPeriod(billingPeriod);
    const claimed = new Set<string>();
    if (!labelKey || feeStructures.length === 0) return claimed;
    const range = (await this.periodRangeResolver(schoolId, claim.academicYear, feeStructures, context))?.(billingPeriod);
    const periodKey = range ? `@${range}` : labelKey;
    const families = await this.feeStructuresService.getFeeFamilies(schoolId, feeStructures, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const period = periodClaimPeriod(periodKey, claim.enrollmentInvoice, claim.academicYear);
    await Promise.all(
      feeStructures.map(async (fee) => {
        const yearPeriod = isYearly(fee) ? yearlyClaimPeriod(fee, claim.academicYear) : undefined;
        for (const part of yearPeriod ? [period, yearPeriod] : [period]) {
          const key = EntityKeyBuilder.invoicePeriodClaim(schoolId, studentId, periodClaimFeeId(fee.feeStructureId, families), part);
          const row = await this.dynamoDBClient.getItem(client, context.tenantId, key, { consistentRead: true });
          if (row) claimed.add(fee.feeStructureId);
        }
      }),
    );
    return claimed;
  }

  /**
   * `POST /invoices/preview` — `generate()` as a dry run. The same planner
   * runs in preview mode, so the lines and totals are the invoice generation
   * would write and `blockers` are the reasons it would refuse it, in the
   * order it checks them. Writes nothing: no account, no invoice number, no
   * invoice, no audit row.
   */
  async previewInvoice(
    schoolId: string,
    dto: GenerateInvoiceInput,
    context: RequestContext,
  ): Promise<InvoicePreviewResponse> {
    const plan = await this.planInvoice(schoolId, dto, context, 'preview', undefined, createSiblingDiscountMemo());

    const studentInfo = await this.identityClient.getStudentInfo(dto.studentId, { ...context, schoolId }, { strict: true });
    // After FIN-1.15 academics answers 404 for a student who is not at this
    // school, so an unconfirmed student is refused as not in school (F-19).
    assertStudentConfirmedInSchool(studentInfo, dto.studentId, schoolId);

    const balanceBroughtForward =
      dto.includeBalanceBroughtForward === false
        ? 0
        : await this.readBalanceBroughtForward(schoolId, dto.studentId, context);

    return {
      lines: toPreviewLines(plan),
      subtotal: round2(plan.built.subtotal),
      discountTotal: round2(plan.built.discountTotal),
      taxTotal: round2(plan.built.taxTotal),
      total: round2(plan.built.grandTotal),
      ...(balanceBroughtForward > 0 ? { balanceBroughtForward } : {}),
      blockers: plan.blockers,
      ...(plan.notices.length > 0 ? { notices: plan.notices } : {}),
    };
  }

  /** The balance `issue()` would state as brought forward if it ran now. */
  private async readBalanceBroughtForward(
    schoolId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<number> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.billingAccount(schoolId, studentId),
    );
    return account && account.balance > 0 ? round2(account.balance) : 0;
  }

  /**
   * `GET /students/:studentId/billable-fees` — for every active fee structure
   * in the academic year, whether it applies to the student (grade and
   * enrollment type), whether generation would refuse it as already billed
   * (one-time or annual this year, or this billing period, under any id of
   * the fee's family), whether it bills
   * automatically at enrollment, and whether the student's agreement covers
   * it. The same rules as generation, read for the whole catalog at once.
   */
  async getBillableFees(
    schoolId: string,
    studentId: string,
    query: { academicYear: string; billingPeriod?: string },
    context: RequestContext,
  ): Promise<BillableFeesResponse> {
    const fees = await this.feeStructuresService.listActiveForYear(schoolId, query.academicYear, context);

    const studentInfo = await this.identityClient.getStudentInfo(studentId, { ...context, schoolId }, { strict: true });
    // After FIN-1.15 academics answers 404 for a student who is not at this
    // school, so an unconfirmed student is refused as not in school (F-19).
    assertStudentConfirmedInSchool(studentInfo, studentId, schoolId);
    const gradeLevel = studentInfo.gradeLevel || null;
    const enrollmentType = fees.some(feeRestrictsEnrollmentType)
      ? await this.readStudentEnrollmentType(schoolId, studentId, fees, query.academicYear, context)
      : null;

    const invoices = await this.scanStudentInvoices(schoolId, studentId, context);
    const families = await this.feeStructuresService.getFeeFamilies(schoolId, fees, context);
    // A termly fee reads ordinals as the school's terms, any other fee as quarters.
    const [rangeOf, termRangeOf] = query.billingPeriod
      ? await Promise.all([
          this.periodRangeResolver(schoolId, query.academicYear, [], context),
          fees.some(fs => fs.frequency === 'term')
            ? this.periodRangeResolver(schoolId, query.academicYear, [{ frequency: 'term' }], context)
            : undefined,
        ])
      : [undefined, undefined];
    const idsOf = (frequency: string) => fees.filter(fs => fs.frequency === frequency && billedOnce(fs)).map(fs => fs.feeStructureId);
    const yearId = idsOf('one_time').length + idsOf('annual').length > 0
      ? await this.academicYearIdOf(schoolId, query.academicYear, context)
      : undefined;
    const bound = await this.boundMatch(schoolId, fees, context);
    const oneTimeBilled = findBilledOneTimeFees(invoices, idsOf('one_time'), query.academicYear, families, yearId, bound);
    const annualBilled = findBilledAnnualFees(invoices, idsOf('annual'), query.academicYear, families, yearId, bound);
    const agreement = await this.readAgreementCoverage(schoolId, studentId, context);
    const optInFees = fees.filter(isOptInFee);
    const assignedFeeIds = optInFees.length > 0
      ? await this.assignedOptInFeeIds(
        schoolId, studentId, optInFees, await this.schoolToday(context), context,
        await this.stayPeriodFor(schoolId, query, optInFees, context),
      )
      : NO_ASSIGNED_FEES;

    return {
      gradeLevel,
      enrollmentType,
      fees: fees.map(fs => {
        const reason = partitionFeesForStudent([fs], { gradeLevel, enrollmentType, assignedFeeIds }).excluded[0]?.reason;
        const billed =
          oneTimeBilled.get(fs.feeStructureId) ??
          annualBilled.get(fs.feeStructureId) ??
          findPeriodDuplicate(invoices, [fs.feeStructureId], query.billingPeriod, undefined, families, fs.frequency === 'term' ? termRangeOf : rangeOf);
        return {
          feeStructureId: fs.feeStructureId,
          applies: !reason,
          ...(reason ? { notApplicableReason: reason } : {}),
          ...(billed
            ? {
                billed: {
                  invoiceId: billed.invoiceId,
                  invoiceNumber: billed.invoiceNumber,
                  ...(billed.billingPeriod ? { billingPeriod: billed.billingPeriod } : {}),
                  status: billed.status,
                },
              }
            : {}),
          autoAppliedAtEnrollment: fs.autoApplyOnEnrollment === true,
          ...(agreement && fs.feeType && agreement.coveredFeeTypes.has(fs.feeType)
            ? { agreementCovered: { agreementId: agreement.agreementId } }
            : {}),
        };
      }),
    };
  }

  /**
   * The student's active agreement today and the fee types it covers, or
   * null. Best-effort, like the bulk preview's projection: the read is
   * informational here, and generation applies the agreement itself.
   */
  private async readAgreementCoverage(
    schoolId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<{ agreementId: string; coveredFeeTypes: Set<string> } | null> {
    if (!this.agreementResolver || !(await financeSwitchOn('finAgreements', context.tenantId))) return null;
    try {
      const resolved = await this.agreementResolver.getActiveAgreementForStudent(
        studentId,
        schoolId,
        await this.schoolToday(context),
        context,
      );
      if (!resolved) return null;
      return {
        agreementId: resolved.agreement.agreementId,
        coveredFeeTypes: new Set(resolved.agreement.coveredFeeTypes as string[]),
      };
    } catch (err) {
      this.logger.warn(
        `getBillableFees: agreement lookup failed studentId=${studentId} schoolId=${schoolId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * FB-0.1(c) — status filter parts shared by every invoice list path.
   *
   * For `status === 'overdue'` the filter matches the DERIVED overdue set,
   * not just the stored status: the sweep no longer flips past-due
   * `partially_paid` rows to stored-overdue, so a plain `#status = :status`
   * filter would silently drop them from "overdue" views. The expansion is
   * a FilterExpression-only change on the SAME key condition (gsi pk +
   * begins_with 'INVOICE'), so pagination cursors are untouched — no
   * two-query merge needed. Past-due `issued` rows still reach the stored
   * set via the sweep, exactly as before.
   *
   * A list of statuses matches any of them, `overdue` with the same meaning.
   */
  private pushStatusFilter(
    statusOrList: string | string[],
    filterParts: string[],
    filterValues: Record<string, any>,
    filterNames: Record<string, string>,
    today: string,
  ): void {
    filterNames['#status'] = 'status';
    if (Array.isArray(statusOrList) && statusOrList.length > 1) {
      const keys = statusOrList.map((value, i) => {
        filterValues[`:status${i}`] = value;
        return `:status${i}`;
      });
      const matches = [`#status IN (${keys.join(', ')})`];
      if (statusOrList.includes('overdue')) {
        matches.push('(#status = :partiallyPaid AND dueDate < :today)');
        filterValues[':partiallyPaid'] = 'partially_paid';
        filterValues[':today'] = today;
      }
      filterParts.push(`(${matches.join(' OR ')})`);
      return;
    }
    const status = Array.isArray(statusOrList) ? statusOrList[0] : statusOrList;
    if (status === 'overdue') {
      filterParts.push(
        '(#status = :status OR (#status = :partiallyPaid AND dueDate < :today))',
      );
      filterValues[':status'] = 'overdue';
      filterValues[':partiallyPaid'] = 'partially_paid';
      filterValues[':today'] = today;
    } else {
      filterParts.push('#status = :status');
      filterValues[':status'] = status;
    }
  }

  /**
   * EPIC-FB FB-5.5 — optional billingSource filter shared by the three
   * invoice list paths (school GSI1 `list`, per-student GSI2
   * `listForStudents`, grade GSI14 `listBySchoolAndGrade`):
   * `'agreement'` keeps invoices priced by a BillingAgreement (header
   * `agreementId` present); `'standard'` keeps catalog-priced invoices
   * (attribute absent — FB-3.2 back-compat: pre-agreement rows carry
   * nothing). FilterExpression-only on the same key conditions, so absent
   * param leaves every query byte-identical to today.
   */
  private pushBillingSourceFilter(billingSource: string, filterParts: string[]): void {
    if (billingSource === 'agreement') {
      filterParts.push('attribute_exists(agreementId)');
    } else if (billingSource === 'standard') {
      filterParts.push('attribute_not_exists(agreementId)');
    } else {
      throw new BadRequestException(
        `Invalid billingSource '${billingSource}' — expected 'agreement' or 'standard'`,
      );
    }
  }

  /** Inclusive due and issue date bounds; the upper bound also holds a timestamp on that day. */
  private pushDateRangeFilter(
    range: InvoiceDateRange,
    filterParts: string[],
    filterValues: Record<string, unknown>,
  ): void {
    if (range.dueFrom) {
      filterParts.push('dueDate >= :dueFrom');
      filterValues[':dueFrom'] = range.dueFrom;
    }
    if (range.dueTo) {
      filterParts.push('dueDate < :dueBefore');
      filterValues[':dueBefore'] = addDays(range.dueTo, 1);
    }
    if (range.issuedFrom) {
      filterParts.push('issuedDate >= :issuedFrom');
      filterValues[':issuedFrom'] = range.issuedFrom;
    }
    if (range.issuedTo) {
      filterParts.push('issuedDate < :issuedBefore');
      filterValues[':issuedBefore'] = addDays(range.issuedTo, 1);
    }
  }

  /**
   * FB-0.2 (live finding L1) — resolve the school's CURRENT display name
   * for read-time responses/renders. The stored `invoice.schoolName` is an
   * at-issuance archival snapshot; operator-facing reads prefer the live
   * name. Returns null on any failure (including identity being down) so
   * callers fall back to the stored snapshot — never throws.
   */
  private async resolveCurrentSchoolName(
    schoolId: string,
    context: RequestContext,
  ): Promise<string | null> {
    try {
      const name = await this.identityClient.getSchoolName(schoolId, context);
      if (!name) {
        this.logger.warn(
          `resolveCurrentSchoolName: school lookup returned no name for ` +
            `schoolId=${schoolId} — falling back to stored snapshot`,
        );
      }
      return name;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `resolveCurrentSchoolName: school lookup failed for schoolId=${schoolId}: ` +
          `${msg.slice(0, 200)} — falling back to stored snapshot`,
      );
      return null;
    }
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: InvoiceDateRange & {
      /** One status, or a list matching any of them. */
      status?: string | string[];
      studentId?: string;
      academicYear?: string;
      academicYearLabels?: string[];
      /** FB-5.5 — see pushBillingSourceFilter. */
      billingSource?: 'agreement' | 'standard';
      /** Only invoices priced by this agreement version chain. */
      agreementChainId?: string;
      /**
       * Honoured on the studentId branch only. Without a studentId the
       * controller routes a grade to `listBySchoolAndGrade` (GSI14).
       */
      gradeLevel?: string;
      limit?: number;
      cursor?: string;
      /**
       * #348 — invoice-number lookup. Prefix match on GSI3
       * (`gsi3sk = INVNUM#{number}`), so a pasted number or the leading
       * part of one both work.
       */
      invoiceNumber?: string;
      /**
       * Student name (any part) or student number, or an invoice number
       * (`INV…`, prefix). Case- and diacritic-insensitive; under two
       * characters it is ignored.
       */
      search?: string;
    } = {},
  ): Promise<{ items: Invoice[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const currentSchoolName = await this.resolveCurrentSchoolName(schoolId, context);
    const today = await this.schoolToday(context);
    const number = numberSearch(options.search);
    if (number?.kind === 'invoice' && !options.invoiceNumber) {
      return this.list(schoolId, context, { ...options, search: undefined, invoiceNumber: number.prefix });
    }
    const term = number ? undefined : searchTerm(options.search);
    if (term && !options.studentId) {
      return this.searchByStudent(schoolId, term, context, client, options);
    }

    // Every filter narrows within the student's partition. This branch used
    // to apply none of them, so `?studentId=X&status=draft` returned all of
    // the student's invoices in every status.
    if (options.studentId) {
      const gsi2pk = GSIKeyBuilder.studentScope(context.tenantId, options.studentId);
      // The student partition spans every school in the tenant; the caller is
      // authorized for the URL's school only, so keep the other schools out.
      const filter = this.buildStudentListFilter(options, today);
      const expression = ['schoolId = :schoolId', filter.expression].filter(Boolean).join(' AND ');
      const result = await this.queryInvoicesPage(
        client,
        'GSI2',
        gsi2pk,
        { expression, values: { ...filter.values, ':schoolId': schoolId }, names: filter.names },
        options.limit || 50,
        options.cursor,
      );

      return {
        items: result.items.map(e => invoiceEntityToDto(e, { currentSchoolName, today })),
        lastEvaluatedKey: result.lastEvaluatedKey,
        hasMore: result.hasMore,
      };
    }

    // #348 — invoice-number lookup goes to GSI3, the index built for exactly
    // this and until now never read. A prefix query on the sort key, so no
    // FilterExpression and none of the page starvation this endpoint used to
    // have. The search box previously filtered only the rows the client had
    // already loaded, so a real invoice number reported "no results" whenever
    // it was not on the loaded page.
    const filter = this.buildSchoolListFilter(options, today);
    const invoiceNumber = options.invoiceNumber?.trim();
    if (invoiceNumber) {
      const result = await this.queryInvoicesPage(
        client,
        'GSI3',
        GSIKeyBuilder.invoiceLookup(context.tenantId, schoolId),
        filter,
        options.limit || 50,
        options.cursor,
        GSIKeyBuilder.invoiceNumber(invoiceNumber),
      );
      return { ...result, items: result.items.map(e => invoiceEntityToDto(e, { currentSchoolName, today })) };
    }

    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const result = await this.queryInvoicesPage(
      client, 'GSI1', gsi1pk, filter, options.limit || 50, options.cursor,
      'INVOICE', options.status ? statusSortPrefixes(options.status) : undefined,
    );
    return { ...result, items: result.items.map(e => invoiceEntityToDto(e, { currentSchoolName, today })) };
  }

  /** The status, academic year, billing source and date filters of a school-wide read (GSI1 or GSI3). */
  private buildSchoolListFilter(options: InvoiceDateRange & {
    status?: string | string[];
    academicYear?: string;
    academicYearLabels?: string[];
    billingSource?: 'agreement' | 'standard';
    agreementChainId?: string;
  }, today: string): { expression?: string; values?: Record<string, any>; names?: Record<string, string> } {
    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};
    const filterNames: Record<string, string> = {};
    if (options.status) {
      this.pushStatusFilter(options.status, filterParts, filterValues, filterNames, today);
    }
    if (options.academicYear) {
      pushYearFilter(options, filterParts, filterValues);
    }
    if (options.billingSource) {
      this.pushBillingSourceFilter(options.billingSource, filterParts);
    }
    if (options.agreementChainId) {
      filterParts.push('agreementChainId = :agreementChainId');
      filterValues[':agreementChainId'] = options.agreementChainId;
    }
    this.pushDateRangeFilter(options, filterParts, filterValues);
    return {
      expression: filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      values: Object.keys(filterValues).length > 0 ? filterValues : undefined,
      names: Object.keys(filterNames).length > 0 ? filterNames : undefined,
    };
  }

  /**
   * Totals of every invoice the staff list returns for `filters`: the list's
   * own reads, paged to the end or to `totalsLimits` (`truncated`). Reused
   * for TOTALS_CACHE_TTL_MS per tenant, school and filters, until anything is written.
   */
  async totals(
    schoolId: string,
    context: RequestContext,
    filters: InvoiceListFilters,
    monthBy: InvoiceTotalsMonthBy = 'due',
  ): Promise<InvoiceTotalsResponse> {
    const key = invoiceTotalsCacheKey(context.tenantId, schoolId, filters, monthBy);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // Read before the rows, so a write during the reads leaves this copy behind.
    const stamp = await this.dynamoDBClient.writeStamp(client, context.tenantId);
    const cached = this.totalsCache.get(key);
    if (cached && Date.now() - cached.at < TOTALS_CACHE_TTL_MS && cached.revision === stamp?.revision) return cached.value;

    const [read, asOf, calendarSystem] = await Promise.all([
      this.readStaffList(schoolId, context, filters),
      this.schoolToday(context),
      this.tenantSettings.getCalendarSystem(context),
    ]);
    const value: InvoiceTotalsResponse = {
      schoolId,
      asOf,
      calendarSystem,
      monthBy,
      ...summarizeInvoiceTotals(read.items, { asOf, calendarSystem, monthBy }),
      truncated: read.truncated,
    };
    if (stamp && Date.now() - stamp.busyUntil > WRITE_SETTLE_MS) {
      if (this.totalsCache.size >= TOTALS_CACHE_MAX_ENTRIES) {
        this.totalsCache.delete(this.totalsCache.keys().next().value!);
      }
      this.totalsCache.set(key, { value, at: Date.now(), revision: stamp.revision });
    }
    return value;
  }

  /**
   * #1506 — open money by due date over `from..to` (school days): per due
   * date the amount still due, the invoices and the distinct students.
   * Issued, partially paid and overdue invoices only; the status-and-due-date
   * sort key narrows the read to the range.
   */
  async dueByDate(
    schoolId: string,
    context: RequestContext,
    range: { from: string; to: string },
  ): Promise<InvoicesDueResponse> {
    const [read, asOf] = await Promise.all([
      this.readStaffList(schoolId, context, {
        status: ['issued', 'partially_paid', 'overdue'],
        dueFrom: range.from,
        dueTo: range.to,
      }),
      this.schoolToday(context),
    ]);
    const days = new Map<string, { paisa: number; invoices: number; students: Set<string> }>();
    for (const inv of read.items) {
      if (!inv.dueDate || inv.amountDue <= 0) continue;
      const day = days.get(inv.dueDate) ?? { paisa: 0, invoices: 0, students: new Set<string>() };
      day.paisa += toPaisa(inv.amountDue);
      day.invoices++;
      if (inv.studentId) day.students.add(inv.studentId);
      days.set(inv.dueDate, day);
    }
    const items = [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dueDate, d]) => ({
        dueDate,
        openAmount: fromPaisa(d.paisa),
        invoiceCount: d.invoices,
        studentCount: d.students.size,
      }));
    return {
      schoolId,
      from: range.from,
      to: range.to,
      asOf,
      items,
      totalOpen: fromPaisa(items.reduce((n, i) => n + toPaisa(i.openAmount), 0)),
      truncated: read.truncated,
    };
  }

  /**
   * #1510 — for each due date in `from..to`, the part of the open amount
   * likely paid on time (each family's share of its past-year invoices paid
   * by the due date) and the part at risk (families already overdue today).
   * A simple estimate; `schoolOnTimeShare` is the fallback for a family with
   * no history, null when the school has none.
   */
  async paymentForecast(
    schoolId: string,
    context: RequestContext,
    range: { from: string; to: string },
  ): Promise<PaymentForecast & { schoolId: string; from: string; to: string; asOf: string; truncated: boolean }> {
    const today = await this.schoolToday(context);
    const yearAgo = addDays(today, -365);
    const open = ['issued', 'partially_paid', 'overdue'];
    const [upcoming, overdue, history, families, tz] = await Promise.all([
      this.readStaffList(schoolId, context, { status: open, dueFrom: range.from, dueTo: range.to }),
      this.readStaffList(schoolId, context, { status: open, dueTo: addDays(today, -1) }),
      this.readStaffList(schoolId, context, { dueFrom: yearAgo, dueTo: addDays(today, -1) }),
      this.identityClient.listFamilies(schoolId, context),
      this.identityClient.getTenantTimezone(context).catch(() => null),
    ]);
    const familyKey = new Map<string, string>();
    for (const f of families ?? []) for (const id of f.memberStudentIds) familyKey.set(id, f.id);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const payments: ForecastPayment[] = [];
    let cursor: ReturnType<typeof decodeCursor>;
    let truncated = upcoming.truncated || overdue.truncated || history.truncated;
    for (let page = 0; ; page++) {
      if (page >= 40) {
        truncated = true;
        break;
      }
      const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'PAYMENT', 'begins_with',
        undefined, undefined, undefined, 500, true, cursor,
      );
      for (const pay of result.items) {
        if (pay.status !== 'completed' && pay.status !== 'partially_refunded') continue;
        const day = schoolDayOfStored(pay.paidAt || pay.createdAt, tz);
        const legs = (pay.applications ?? []).length
          ? pay.applications!.flatMap((a) => (a.targetType === 'invoice' ? [{ invoiceId: a.invoiceId, amount: a.amount }] : []))
          : pay.invoiceId ? [{ invoiceId: pay.invoiceId, amount: pay.amount }] : [];
        for (const leg of legs) payments.push({ ...leg, day });
      }
      if (!result.lastEvaluatedKey) break;
      cursor = decodeCursor(result.lastEvaluatedKey);
    }

    const forecast = buildPaymentForecast({
      today,
      upcoming: upcoming.items.map(forecastRow),
      overdue: overdue.items.map(forecastRow),
      history: history.items.map(forecastRow),
      payments,
      familyOf: (studentId) => familyKey.get(studentId) ?? studentId,
    });
    return { schoolId, from: range.from, to: range.to, asOf: today, ...forecast, truncated };
  }

  /**
   * #1503 — children enrolled now with a monthly or quarterly fee that applies
   * to them and no non-cancelled invoice carrying `period` (a school month
   * `YYYY-MM`, or the billing-period label). The school's current academic
   * year, or the one named by `academicYear`.
   */
  async unbilled(
    schoolId: string,
    context: RequestContext,
    request: { period: string; academicYear?: string },
  ): Promise<{ schoolId: string; period: string; academicYear: string; items: UnbilledChild[]; estimatedTotal: number; truncated: boolean }> {
    const periodKey = normaliseBillingPeriod(request.period);
    if (!periodKey) {
      throw new BadRequestException({ code: FinanceErrors.BILLING_PERIOD_REQUIRED, message: 'period is required' });
    }
    const [years, today, calendarSystem] = await Promise.all([
      this.identityClient.getAcademicYears(schoolId, context),
      this.schoolToday(context),
      this.tenantSettings.getCalendarSystem(context),
    ]);
    if (!years) {
      throw new ServiceUnavailableException({ code: FinanceErrors.IDENTITY_UNAVAILABLE, message: 'The academic year could not be looked up; try again' });
    }
    const wanted = request.academicYear?.trim().toLowerCase();
    const year = wanted
      ? years.find((y) => y.name.trim().toLowerCase() === wanted || y.yearId === request.academicYear)
      : years.find((y) => y.startDate && y.endDate && y.startDate.slice(0, 10) <= today && today <= y.endDate.slice(0, 10));
    if (!year) {
      throw new BadRequestException({ code: FinanceErrors.ACADEMIC_YEAR_NOT_FOUND, message: 'No academic year found for this period; pass academicYear' });
    }

    const monthLike = /^\d{4}-\d{2}$/.test(periodKey);
    const month = monthLike
      ? calendarMonthOf(calendarSystem === 'bikram_sambat' ? bsToGregorian(+periodKey.slice(0, 4), +periodKey.slice(5), 1) : `${periodKey}-01`, calendarSystem)
      : undefined;
    const inPeriod = (inv: { billingPeriod?: string; issuedDate?: string }) => {
      if (inv.billingPeriod) return normaliseBillingPeriod(inv.billingPeriod) === periodKey;
      const issued = inv.issuedDate?.slice(0, 10);
      return !!month && !!issued && issued >= month.startDate && issued <= month.endDate;
    };

    const [catalog, directory, invoiceRead] = await Promise.all([
      this.feeStructuresService.listActiveForYear(schoolId, year.name, context),
      this.identityClient.getStudentDirectoryBySchool(schoolId, context),
      this.readStaffList(schoolId, context, { academicYear: year.name }),
    ]);
    const recurring = catalog.filter((fee) =>
      (fee.frequency === 'monthly' || fee.frequency === 'quarterly' || fee.frequency === 'term')
      && !fee.deletedAt && !fee.isOverride
      && (!month || (fee.effectiveFrom.slice(0, 10) <= month.endDate && (!fee.effectiveTo || fee.effectiveTo.slice(0, 10) >= month.startDate))));
    const active = [...directory].filter(([, d]) => d.status === 'active');
    const stayPeriod = month && recurring.some(isStayProRatedFee) && await financeFlagOn('finHostelProration', context.tenantId)
      ? { start: month.startDate, end: month.endDate }
      : undefined;
    const optIn = await this.seedFeeAssignmentMemo(schoolId, recurring, context, month?.startDate ?? today, stayPeriod);
    const enrollmentMemo: EnrollmentTypeMemo = new Map();
    await this.seedEnrollmentTypeMemo(schoolId, recurring, year.name, active.map(([id]) => id), context, enrollmentMemo);
    const students = active.map(([studentId, d]) => ({
      studentId,
      studentName: d.fullName ?? studentId,
      gradeLevel: d.gradeLevel,
      fees: partitionFeesForStudent(recurring, {
        gradeLevel: d.gradeLevel,
        enrollmentType: enrollmentMemo.get(studentId) ?? null,
        assignedFeeIds: optIn.get(studentId) ?? NO_ASSIGNED_FEES,
      }).applicable,
    }));
    const families = await this.feeStructuresService.getFeeFamilies(schoolId, recurring, context);
    const items = findUnbilledChildren(students, invoiceRead.items, families, inPeriod);
    return {
      schoolId,
      period: request.period,
      academicYear: year.name,
      items,
      estimatedTotal: fromPaisa(items.reduce((n, c) => n + toPaisa(c.estimatedAmount), 0)),
      truncated: invoiceRead.truncated,
    };
  }

  /** The operator's due date, else the earliest the fees' `dueDateRule`s give for an invoice issued on `issuedDate`. */
  private resolveDueDate(
    typed: string | undefined,
    fees: ReadonlyArray<Pick<FeeStructureEntity, 'dueDateRule'>>,
    issuedDate: string,
  ): string {
    if (typed) return typed;
    const ruled = dueDateFromFees(fees, issuedDate);
    if (!ruled) {
      throw new BadRequestException({
        code: FinanceErrors.DUE_DATE_REQUIRED,
        message: 'A due date is required: none of the fees being billed has a due-date rule',
      });
    }
    return ruled;
  }

  /**
   * One page of the staff list in the order of `sort`, resuming after the last
   * row of the previous page, so invoices made or removed in between are
   * neither skipped nor repeated. Undefined when the list is too large to
   * order in full.
   *
   * `number` alone is read straight from the number index (GSI3). The other
   * sorts, and any narrowed by grade, student, name or group, order the whole
   * filtered list: the first page reads it, later pages reuse that order for
   * SORT_CACHE_TTL_MS and re-read only their own rows.
   */
  async listSorted(
    schoolId: string,
    context: RequestContext,
    filters: InvoiceListFilters & { studentIds?: string[] },
    sort: InvoiceSort,
    page: { limit?: number; cursor?: string },
  ): Promise<{ items: Invoice[]; lastEvaluatedKey?: string; hasMore: boolean; sort: InvoiceSort } | undefined> {
    const limit = clampLimit(page.limit || 50);
    const currentSchoolName = await this.resolveCurrentSchoolName(schoolId, context);
    const today = await this.schoolToday(context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const toDto = (e: InvoiceEntity) => invoiceEntityToDto(e, { currentSchoolName, today });

    if (sort === 'number' && !filters.gradeLevel && !filters.studentId && !filters.studentIds && !filters.search) {
      const labels = await this.yearLabels(schoolId, filters.academicYear, context);
      const result = await queryGSIMatches<InvoiceEntity>(
        this.dynamoDBClient, client, 'GSI3', GSIKeyBuilder.invoiceLookup(context.tenantId, schoolId), {
          skPrefix: GSIKeyBuilder.invoiceNumber(filters.invoiceNumber?.trim() ?? ''),
          ...this.schoolListQueryOptions({ ...filters, ...(labels && { academicYearLabels: labels }) }, today),
          limit,
          cursor: page.cursor,
          scanIndexForward: true,
        },
      );
      return { items: result.items.map(toDto), lastEvaluatedKey: result.lastEvaluatedKey, hasMore: result.hasMore, sort };
    }

    const after = page.cursor ? decodeSortCursor(page.cursor, sort) : undefined;
    const asOf = after?.asOf ?? today;
    const key = `${sort}:${asOf}:${invoiceTotalsCacheKey(context.tenantId, schoolId, filters, 'due')}`;
    const cached = after ? this.sortCache.get(key) : undefined;
    let rows = cached && Date.now() - cached.at < SORT_CACHE_TTL_MS ? cached.rows : undefined;
    if (!rows) {
      const read = await this.readStaffList(schoolId, context, filters, this.sortLimits);
      if (read.truncated) {
        this.logger.warn(`list sort=${sort}: schoolId=${schoolId} too many invoices to order; sort left out`);
        return undefined;
      }
      rows = read.items
        .map((inv) => ({ id: inv.id, key: invoiceSortKey(inv, sort, asOf) }))
        .sort((a, b) => compareSortKeys(a.key, b.key));
      this.sortCache.delete(key);
      if (this.sortCache.size >= SORT_CACHE_MAX_ENTRIES) this.sortCache.delete(this.sortCache.keys().next().value!);
      this.sortCache.set(key, { rows, at: Date.now() });
    }

    const slice = rowsAfter(rows, after?.after, limit);
    const found = await this.dynamoDBClient.batchGetItems<InvoiceEntity>(
      client,
      slice.page.map((r) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.invoice(schoolId, r.id) })),
    );
    const byId = new Map(found.map((e) => [e.invoiceId, e]));
    return {
      items: slice.page.flatMap((r) => {
        const e = byId.get(r.id);
        return e ? [toDto(e)] : [];
      }),
      hasMore: slice.hasMore,
      ...(slice.hasMore
        ? { lastEvaluatedKey: encodeSortCursor({ sort, asOf, after: slice.page[slice.page.length - 1].key }) }
        : {}),
      sort,
    };
  }

  private schoolListQueryOptions(filters: InvoiceDateRange & { status?: string | string[]; academicYear?: string; academicYearLabels?: string[]; billingSource?: 'agreement' | 'standard'; agreementChainId?: string }, today: string) {
    const { expression, values, names } = this.buildSchoolListFilter(filters, today);
    return { filterExpression: expression, expressionAttributeValues: values, expressionAttributeNames: names };
  }

  private async readStaffList(
    schoolId: string,
    context: RequestContext,
    filters: InvoiceListFilters & { studentIds?: string[] },
    limits = this.totalsLimits,
  ): Promise<{ items: Invoice[]; truncated: boolean }> {
    const { pageSize, maxInvoices, maxPages, timeBudgetMs } = limits;
    const started = Date.now();
    const items: Invoice[] = [];
    let cursor: string | undefined;
    const labels = await this.yearLabels(schoolId, filters.academicYear, context);
    for (let page = 0; page < maxPages; page++) {
      const options = { ...filters, ...(labels && { academicYearLabels: labels }), limit: pageSize, cursor };
      const result = filters.studentIds
        ? await this.listForStudents(schoolId, filters.studentIds, context, options)
        : readsGradeIndex(filters)
          ? await this.listBySchoolAndGrade(schoolId, filters.gradeLevel!, context, options)
          : await this.list(schoolId, context, options);
      items.push(...await this.inCurrentYearNames(schoolId, result.items, context));
      if (!result.hasMore || !result.lastEvaluatedKey) return { items, truncated: result.hasMore };
      cursor = result.lastEvaluatedKey;
      if (items.length >= maxInvoices || Date.now() - started >= timeBudgetMs) break;
    }
    this.logger.warn(`readStaffList: schoolId=${schoolId} stopped at ${items.length} invoices; the read is partial`);
    return { items, truncated: true };
  }

  /**
   * Of a family's `studentIds`, those whose name or student number matches
   * `term`, from each student's own record (never the school roster, which a
   * family caller cannot read).
   */
  async studentsMatchingSearch(
    term: string,
    studentIds: string[],
    context: RequestContext,
  ): Promise<string[]> {
    const students = await Promise.all(studentIds.map(id => this.identityClient.getStudentInfo(id, context)));
    return studentIds.filter((id, k) => {
      const s = students[k];
      return !!s && matchesSearch(term, `${s.firstName ?? ''} ${s.lastName ?? ''}`, s.studentNumber);
    });
  }

  /**
   * Invoices of the students whose name or student number matches `term`,
   * matched on the school roster and billing-account names and read from each
   * student's own partition (GSI2), SEARCH_STUDENTS_PER_REQUEST students per
   * request, student by student in name order, newest first within each. The
   * cursor names the student (by name and id) and how many of its invoices
   * were returned.
   */
  private async searchByStudent(
    schoolId: string,
    term: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    options: InvoiceDateRange & {
      status?: string | string[];
      academicYear?: string;
      academicYearLabels?: string[];
      billingSource?: 'agreement' | 'standard';
      agreementChainId?: string;
      gradeLevel?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{ items: Invoice[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean }> {
    const students = matchStudents(
      await searchableStudents(
        () => this.identityClient.getStudentDirectoryBySchool(schoolId, context),
        this.dynamoDBClient, client, context.tenantId, schoolId,
      ),
      term,
    );
    const limit = clampLimit(options.limit ?? 50);
    const today = await this.schoolToday(context);
    const filter = this.buildStudentListFilter(options, today);
    const expression = ['schoolId = :schoolId', filter.expression].filter(Boolean).join(' AND ');
    const values = { ...filter.values, ':schoolId': schoolId };
    const { index, offset } = resumeAt(students, decodeWalk(options.cursor));
    const slice = students.slice(index, index + SEARCH_STUDENTS_PER_REQUEST);
    const currentSchoolName = await this.resolveCurrentSchoolName(schoolId, context);
    return walkSubjects(
      slice.map(student => ({
        ...student,
        rows: async () => {
          const rows: Invoice[] = [];
          let cursor: string | undefined;
          for (let page = 0; page < SEARCH_STUDENT_INVOICE_MAX_PAGES; page++) {
            const r = await this.queryInvoicesPage(
              client, 'GSI2', GSIKeyBuilder.studentScope(context.tenantId, student.id),
              { expression, values, names: filter.names }, SEARCH_STUDENT_INVOICE_PAGE, cursor,
            );
            rows.push(...r.items.map(e => invoiceEntityToDto(e, { currentSchoolName, today })));
            if (!r.hasMore) return rows;
            cursor = r.lastEvaluatedKey;
          }
          this.logger.warn(`searchByStudent: studentId=${student.id} has invoices past ${SEARCH_STUDENT_INVOICE_MAX_PAGES} pages`);
          return rows;
        },
      })),
      offset,
      limit,
      index + slice.length < students.length,
    );
  }

  /**
   * List invoices for a specific (school, gradeLevel) pair — Sprint A.4.
   *
   * Uses GSI14 (`gsi14pk = TENANT#tid#SCHOOL#sid#GRADE#grade`,
   * `gsi14sk = INVOICE#issuedDate`) so this is a single Query, NOT a
   * school-wide scan with a post-filter. Only invoices with a resolved
   * `gradeLevel` snapshot appear here — sparse-index by design. The
   * "Unknown" UI bucket (Sprint B.1) reads unresolved rows via a
   * separate path on the `gradeLevelResolutionStatus` attribute.
   *
   * The `INVOICE#` SK prefix lets GSI14 simultaneously serve payment
   * list-by-grade queries (Sprint A.4's PaymentsService counterpart)
   * — same PK, `PAYMENT#` prefix for the SK.
   *
   * Filters that aren't on the SK (status, academicYear) become
   * FilterExpression. Codex round-3 hardening on the helper now uses
   * `LastEvaluatedKey` for `hasMore` so a status-filtered page won't
   * silently starve.
   */
  async listBySchoolAndGrade(
    schoolId: string,
    gradeLevel: string,
    context: RequestContext,
    options: InvoiceDateRange & {
      status?: string | string[];
      academicYear?: string;
      /** FB-5.5 — see pushBillingSourceFilter. */
      billingSource?: 'agreement' | 'standard';
      agreementChainId?: string;
      /** #348 — invoice-number prefix, narrowing within the grade partition. */
      invoiceNumber?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{ items: Invoice[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    if (!gradeLevel || !gradeLevel.trim()) {
      // Defensive: empty/whitespace gradeLevel would build a malformed
      // GSI key and return nothing useful. Reject at the boundary —
      // the caller (controller) should never reach here with empty,
      // but a misrouted internal call MUST NOT silently produce
      // garbage data.
      throw new BadRequestException(
        `listBySchoolAndGrade requires a non-empty gradeLevel; got ${JSON.stringify(gradeLevel)}`,
      );
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const currentSchoolName = await this.resolveCurrentSchoolName(schoolId, context);
    const today = await this.schoolToday(context);
    const gsi14pk = GSIKeyBuilder.schoolGradeScope(context.tenantId, schoolId, gradeLevel);

    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};
    const filterNames: Record<string, string> = {};

    if (options.status) {
      this.pushStatusFilter(options.status, filterParts, filterValues, filterNames, today);
    }
    if (options.academicYear) {
      pushYearFilter(options, filterParts, filterValues);
    }
    if (options.billingSource) {
      this.pushBillingSourceFilter(options.billingSource, filterParts);
    }
    if (options.agreementChainId) {
      filterParts.push('agreementChainId = :agreementChainId');
      filterValues[':agreementChainId'] = options.agreementChainId;
    }
    // #348 — the grade partition already scopes the read, so the number
    // narrows as a filter here rather than routing to GSI3. Going to GSI3
    // instead would drop the grade scope the caller asked for.
    if (options.invoiceNumber?.trim()) {
      filterParts.push('begins_with(invoiceNumber, :invoiceNumber)');
      filterValues[':invoiceNumber'] = options.invoiceNumber.trim();
    }
    this.pushDateRangeFilter(options, filterParts, filterValues);

    const result = await this.queryInvoicesPage(
      client,
      'GSI14',
      gsi14pk as string,
      { expression: filterParts.length > 0 ? filterParts.join(' AND ') : undefined, values: Object.keys(filterValues).length > 0 ? filterValues : undefined, names: Object.keys(filterNames).length > 0 ? filterNames : undefined },
      options.limit || 50,
      options.cursor,
    );

    this.logger.log(
      `listBySchoolAndGrade entity=INVOICE schoolId=${schoolId} grade=${gradeLevel} returned=${result.items.length}`,
    );

    return {
      items: result.items.map(e => invoiceEntityToDto(e, { currentSchoolName, today })),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * List invoices for specific students (used for parent/student scoping).
   * Queries GSI2 per student and merges results.
   */
  async listForStudents(
    schoolId: string,
    studentIds: string[],
    context: RequestContext,
    options: InvoiceDateRange & {
      status?: string | string[];
      academicYear?: string;
      /** FB-5.5 — see pushBillingSourceFilter. */
      billingSource?: 'agreement' | 'standard';
      agreementChainId?: string;
      /** #348 — invoice-number prefix, applied within the student's own rows. */
      invoiceNumber?: string;
      gradeLevel?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{ items: Invoice[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const currentSchoolName = await this.resolveCurrentSchoolName(schoolId, context);
    const today = await this.schoolToday(context);
    const limit = options.limit || 50;

    // Issue #466 — one cursor cannot address N student partitions. The
    // previous implementation applied the SAME cursor to every student's
    // query (a DynamoDB ExclusiveStartKey is partition-specific, so that
    // is never correct) and then discarded it, returning `hasMore` with no
    // way to act on it: a parent could not page past the first page at all.
    // The cursor is now a per-student map.
    const incoming = this.decodeStudentCursors(options.cursor);
    const fetched: Array<{ studentId: string; entity: InvoiceEntity }> = [];
    const nextCursors: Record<string, string> = { ...incoming };
    let anyPartitionHasMore = false;
    // Each student partition spans every school in the tenant. Every caller
    // acts on the URL's school (payments, cancels and reads key invoices by
    // INVOICE#{schoolId}#…), so keep the other schools' invoices out.
    const filter = this.buildStudentListFilter(options, today);
    const expression = ['schoolId = :schoolId', filter.expression].filter(Boolean).join(' AND ');
    const values = { ...filter.values, ':schoolId': schoolId };

    // A saved group can name up to 500 students (#1948): read the partitions
    // LIST_FOR_STUDENTS_CONCURRENCY at a time, not one after another, so a
    // page stays well inside the API Gateway timeout.
    for (let i = 0; i < studentIds.length; i += LIST_FOR_STUDENTS_CONCURRENCY) {
      const batch = studentIds.slice(i, i + LIST_FOR_STUDENTS_CONCURRENCY);
      const results = await Promise.all(batch.map((studentId) => this.queryInvoicesPage(
        client,
        'GSI2',
        GSIKeyBuilder.studentScope(context.tenantId, studentId),
        { expression, values, names: filter.names },
        limit,
        incoming[studentId],
      )));
      results.forEach((result, j) => {
        for (const entity of result.items) fetched.push({ studentId: batch[j], entity });
        if (result.hasMore) anyPartitionHasMore = true;
      });
    }

    // Display order stays createdAt-descending, as before.
    fetched.sort((a, b) => b.entity.createdAt.localeCompare(a.entity.createdAt));
    const page = fetched.slice(0, limit);

    // Advance each student only as far as the OLDEST row of theirs that
    // made this page, measured in index order (gsi2sk), not in createdAt
    // order — the two can disagree, and the cursor has to be expressed in
    // the order the partition is actually read. Students with nothing on
    // this page keep their incoming position so nothing is skipped.
    const oldestIncluded = new Map<string, InvoiceEntity>();
    for (const { studentId, entity } of page) {
      const sk = (entity as unknown as Record<string, string>).gsi2sk;
      const current = oldestIncluded.get(studentId);
      const currentSk = current
        ? (current as unknown as Record<string, string>).gsi2sk
        : undefined;
      if (!current || (sk && currentSk && sk < currentSk)) {
        oldestIncluded.set(studentId, entity);
      }
    }
    for (const [studentId, entity] of oldestIncluded) {
      nextCursors[studentId] = encodeKey(gsiItemKey('GSI2', entity))!;
    }

    const truncated = fetched.length > page.length;
    const hasMore = truncated || anyPartitionHasMore;

    return {
      items: page.map(p => invoiceEntityToDto(p.entity, { currentSchoolName, today })),
      lastEvaluatedKey: hasMore ? this.encodeStudentCursors(nextCursors) : undefined,
      hasMore,
    };
  }

  /**
   * FilterExpression for a read of one student's GSI2 partition, shared by
   * the staff `list({ studentId })` branch and `listForStudents`. The
   * partition already scopes the read, so an invoice number narrows here
   * rather than routing to GSI3, which would widen the read to the school.
   */
  private buildStudentListFilter(options: InvoiceDateRange & {
    status?: string | string[];
    academicYear?: string;
    academicYearLabels?: string[];
    billingSource?: 'agreement' | 'standard';
    agreementChainId?: string;
    invoiceNumber?: string;
    gradeLevel?: string;
  }, today: string): {
    expression?: string;
    values?: Record<string, any>;
    names?: Record<string, string>;
  } {
    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};
    const filterNames: Record<string, string> = {};

    if (options.status) {
      this.pushStatusFilter(options.status, filterParts, filterValues, filterNames, today);
    }
    if (options.academicYear) {
      pushYearFilter(options, filterParts, filterValues);
    }
    if (options.billingSource) {
      this.pushBillingSourceFilter(options.billingSource, filterParts);
    }
    if (options.agreementChainId) {
      filterParts.push('agreementChainId = :agreementChainId');
      filterValues[':agreementChainId'] = options.agreementChainId;
    }
    if (options.invoiceNumber?.trim()) {
      filterParts.push('begins_with(invoiceNumber, :invoiceNumber)');
      filterValues[':invoiceNumber'] = options.invoiceNumber.trim();
    }
    if (options.gradeLevel?.trim()) {
      filterParts.push('gradeLevel = :gradeLevel');
      filterValues[':gradeLevel'] = options.gradeLevel.trim();
    }
    this.pushDateRangeFilter(options, filterParts, filterValues);

    return {
      expression: filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      values: Object.keys(filterValues).length > 0 ? filterValues : undefined,
      names: Object.keys(filterNames).length > 0 ? filterNames : undefined,
    };
  }

  /**
   * Per-student cursor map for `listForStudents`. Opaque to callers; the
   * shape is versioned so a future change can be detected rather than
   * silently misread. An unrecognised or malformed cursor starts from the
   * beginning, which is the same fail-safe `decodeCursor` uses.
   */
  private encodeStudentCursors(cursors: Record<string, string>): string {
    return encodeCursor({ v: 2, s: cursors });
  }

  private decodeStudentCursors(cursor?: string): Record<string, string> {
    const decoded = decodeCursor(cursor);
    if (!decoded || decoded.v !== 2 || typeof decoded.s !== 'object' || decoded.s === null) {
      return {};
    }
    return decoded.s as Record<string, string>;
  }

  /**
   * EPIC-FB FB-4.6 — open (payable, amount still due) invoice ENTITIES for
   * one student at one school. Same GSI2 student-scope query shape as
   * `listForStudents`, narrowed to the family-payment need: status ∈
   * {issued, partially_paid, overdue} AND amountDue > 0, school-filtered
   * (GSI2 spans a student's invoices across schools; this endpoint is
   * school-scoped, so cross-school rows are excluded here).
   *
   * NEW read-only method by design — existing list/query helpers stay
   * untouched (Package E golden contract).
   */
  async listOpenInvoiceEntitiesForStudent(
    schoolId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<InvoiceEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Review F2 — the FilterExpression makes single-page reads starve
    // (Limit applies before the filter); read to exhaustion.
    return this.queryStudentInvoicesExhaustive(
      client,
      studentId,
      'schoolId = :schoolId AND #status IN (:issued, :partially_paid, :overdue) AND amountDue > :zero',
      {
        ':schoolId': schoolId,
        ':issued': 'issued',
        ':partially_paid': 'partially_paid',
        ':overdue': 'overdue',
        ':zero': 0,
      },
      { '#status': 'status' },
      false,
      context,
    );
  }

  async get(
    schoolId: string,
    invoiceId: string,
    context: RequestContext,
  ): Promise<Invoice> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.invoice(schoolId, invoiceId);

    const entity = await this.dynamoDBClient.getItem<InvoiceEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!entity) throw new NotFoundException(`Invoice ${invoiceId} not found`);

    const currentSchoolName = await this.resolveCurrentSchoolName(schoolId, context);
    const today = await this.schoolToday(context);
    return invoiceEntityToDto(entity, { currentSchoolName, today });
  }

  /**
   * Render the invoice as a PDF buffer. Sprint C.1.5 — the **first
   * user-visible PDF in prod**.
   *
   * Orchestration only — every piece of rendering logic lives in
   * `renderInvoiceToPdfBuffer`. This method:
   *   1. Loads the persisted Invoice (404 if missing)
   *   2. Parallel-fetches branding + template config from identity
   *   3. Calls the pure renderer
   *   4. Emits a structured `pdf_generated` audit log entry (fire-and-forget;
   *      finance can't write directly to identity's AuditLog table, so V1
   *      uses CloudWatch structured logging — operators can grep + future
   *      analytics Lambda can consume). When `PDF_TIMING_ENABLED=true` is
   *      set on the task definition, the log line carries per-call stage
   *      timings: `stageDdbMs`, `stageBrandingMs`, `stageTemplateMs`,
   *      `stageIdentityWallMs` (the Promise.all wall-clock), `stageRenderMs`.
   *      Drives the Finance bulk-ops Sprint 0.1 latency spike; gated so it
   *      is off by default in prod per the locked sprint plan.
   *
   * Ownership enforcement happens at the CONTROLLER (mirror of the existing
   * `get` endpoint pattern — see invoices.controller.ts:148-149); this
   * service method assumes the caller has already gated access.
   *
   * `fallbackArchetype: 'PABSON'` is passed to `getCurrentTemplate` so that
   * if identity is mid-deploy and 5xx-ing, PABSON tenants still get the
   * dual-language / dual-date defaults rather than degrading to GENERIC.
   * This is the V1 conservative choice (most pilot tenants are PABSON);
   * future PR can switch to dynamic archetype lookup via Tenant metadata.
   */
  async getPdf(
    schoolId: string,
    invoiceId: string,
    context: RequestContext,
    options?: { fallbackArchetype?: PdfArchetype },
  ): Promise<Buffer> {
    const tStart = Date.now();
    const stored = await this.getEntity(schoolId, invoiceId, context);
    const [invoice] = await this.inCurrentYearNames(schoolId, [stored], context);
    const tAfterDdb = Date.now();

    // Parallel fetch: branding sub-document + template config.
    // Branding errors are swallowed → render with branding:null + no logo,
    // since a missing/erroring branding response shouldn't block PDF
    // generation. Template errors fall through to the C.1.4 5xx fallback
    // (descriptor.defaults) — same graceful-degradation principle.
    //
    // Sprint 0.1: each call is individually timed inside the Promise.all so
    // the spike can attribute latency to branding vs template specifically,
    // not just to the combined wall-clock. The two start timestamps are
    // captured at scheduling time (effectively the same instant as `tAfterDdb`
    // since `Promise.all` schedules both synchronously), and each call's
    // `.then` records its own duration when it resolves.
    const brandingStart = Date.now();
    const brandingPromise = this.identityClient
      .getBranding(schoolId, context)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `getPdf: branding fetch failed schoolId=${schoolId} invoiceId=${invoiceId}: ` +
            `${message.slice(0, 200)} — rendering without branding`,
        );
        return { branding: null, urls: undefined };
      })
      .then((result) => ({ result, ms: Date.now() - brandingStart }));

    const templateStart = Date.now();
    const templatePromise = this.identityClient
      .getCurrentTemplate(schoolId, 'INVOICE', context, {
        fallbackArchetype: options?.fallbackArchetype ?? 'PABSON',
      })
      .then((result) => ({ result, ms: Date.now() - templateStart }));

    // FB-0.2 — current school name for the PDF header (stored snapshot is
    // the fallback). Joins the identity fan-out so it adds no wall-clock.
    const schoolNamePromise = this.resolveCurrentSchoolName(schoolId, context);

    // Best effort, like branding: the invoice prints without the number.
    const studentPromise = this.identityClient.getStudentInfo(invoice.studentId, { ...context, schoolId });

    const [brandingTimed, templateTimed, currentSchoolName, student] = await Promise.all([
      brandingPromise,
      templatePromise,
      schoolNamePromise,
      studentPromise,
    ]);
    const brandingResult = brandingTimed.result;
    const templateResponse = templateTimed.result;
    const tAfterIdentity = Date.now();

    // The InvoiceTemplateConfig shape is a structural subtype of
    // PdfTemplateConfig + extra fields; identity returns a Record<string,
    // unknown> over the wire. Cast at the boundary; the C.1.1 + C.1.3
    // contract guarantees the shape.
    const templateConfig = templateResponse.templateConfig as unknown as InvoiceTemplateConfig;

    // Plan §5d — logo optimization parity with the bulk workers.
    // Without this step, the individual-PDF endpoint embeds the raw
    // 1.73 MB 2000×2000 school logo as an uncompressed FlateDecode
    // XObject → ~1.8 MB PDF (97.8% of which is the logo). With this
    // step, the same PDF ends up ~200 KB. Fail-open: on any error the
    // optimizer returns the original URL unchanged so the render still
    // produces a working (but bloated) PDF. Individual endpoints have
    // a shorter latency SLA than bulk workers so we use the service's
    // default 3 s fetch timeout instead of the workers' 10 s.
    const optimizedLogoSrc = await this.pdfLogoOptimizer.optimize(
      brandingResult.urls?.logo,
    );
    const urlsWithOptimizedLogo = brandingResult.urls
      ? { ...brandingResult.urls, logo: optimizedLogoSrc }
      : undefined;

    const printed = currentSchoolName ? { ...invoice, schoolName: currentSchoolName } : invoice;
    const buffer = await renderInvoiceToPdfBuffer({
      verifyUrl: await this.invoiceCheckAddress(printed, context),
      invoice: printed,
      branding: brandingResult.branding,
      urls: urlsWithOptimizedLogo,
      templateConfig,
      // V1: derive locale from template's labelLanguages — primary language
      // wins. PABSON dual-language ['en', 'ne'] → 'en-US' (since en-US is
      // the format-locale used by formatCurrency for NPR). Future PR can
      // resolve to the tenant's WorkspaceSettings.defaultLocale.
      locale: resolvePrimaryLocale(templateConfig.labelLanguages),
      studentNumber: student?.studentNumber,
    });
    const tAfterRender = Date.now();

    // Fire-and-forget structured audit log. CloudWatch metric filter +
    // alarm can target this string in ops; analytics Lambda can later
    // subscribe to log events. NOT a DDB audit row (cross-service writes
    // to identity's AuditLog table aren't part of the V1 architecture).
    //
    // Stage-level timings are gated behind PDF_TIMING_ENABLED so the
    // log shape stays identical to the pre-Sprint-0.1 audit line by
    // default — the spike flips the flag on dev-pabson-primary's task
    // definition, captures measurements, then flips it back.
    const timingEnabled = process.env.PDF_TIMING_ENABLED === 'true';
    this.logger.log(
      JSON.stringify({
        event: 'pdf_generated',
        docType: 'INVOICE',
        schoolId,
        invoiceId,
        invoiceNumber: invoice.invoiceNumber,
        userId: context.userId,
        tenantId: context.tenantId,
        sizeBytes: buffer.length,
        templateSource: templateResponse.source,
        templateId: templateResponse.templateId,
        durationMs: tAfterRender - tStart,
        ...(timingEnabled && {
          stageDdbMs: tAfterDdb - tStart,
          stageBrandingMs: brandingTimed.ms,
          stageTemplateMs: templateTimed.ms,
          stageIdentityWallMs: tAfterIdentity - tAfterDdb,
          stageRenderMs: tAfterRender - tAfterIdentity,
        }),
      }),
    );

    return buffer;
  }

  async getEntity(
    schoolId: string,
    invoiceId: string,
    context: RequestContext,
  ): Promise<InvoiceEntity> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.invoice(schoolId, invoiceId);

    const entity = await this.dynamoDBClient.getItem<InvoiceEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!entity) throw new NotFoundException(`Invoice ${invoiceId} not found`);
    return entity;
  }

  /**
   * EPIC-FB FB-5.4 — invoice provenance ("why") trace. NEW read-only
   * method: resolves every line to its pricing source — fee-structure
   * version, agreement version, discount rule, or operator custom line —
   * plus the fee structures an agreement line suppressed.
   *
   * Referent resolution is best-effort by design: line snapshots are
   * immutable but their referents move on (fee-structure versioning
   * creates superseded-but-present rows; deletes remove rows entirely;
   * agreements supersede/cancel). Any referent that no longer resolves
   * degrades to id-only (WARN, never a 5xx).
   *
   * **`overrides[]` (BH-1.2/1.3):** when the operator bypassed an ACTIVE
   * agreement (`overrideAgreement: true`), the write path now persists a
   * queryable `finance.agreement.bypassed` audit row carrying the real
   * invoiceId (in addition to the immediate CloudWatch line). This trace
   * resolves those rows into `overrides[]` (each: agreementId, title,
   * requestedFeeStructureIds, bypassedAt, operatorId). The lookup is
   * best-effort: if the audit query fails (or the audit service isn't wired),
   * `overrides` is omitted — never a 5xx.
   */
  async getProvenance(
    schoolId: string,
    invoiceId: string,
    context: RequestContext,
  ): Promise<InvoiceProvenanceDto> {
    const entity = await this.getEntity(schoolId, invoiceId, context);
    const lines = entity.lineItems ?? [];

    const feeStructureIds = new Set<string>();
    const agreementIds = new Set<string>();
    const discountRuleIds = new Set<string>();
    if (entity.agreementId) agreementIds.add(entity.agreementId);
    for (const li of lines) {
      if (li.agreementId) {
        agreementIds.add(li.agreementId);
        for (const id of li.suppressedFeeStructureIds ?? []) feeStructureIds.add(id);
      } else if (!li.isCustom) {
        feeStructureIds.add(li.feeStructureId);
      }
      if (li.discountRuleId) discountRuleIds.add(li.discountRuleId);
    }

    const fsById = new Map<string, { name: string; feeType?: string }>();
    if (feeStructureIds.size > 0) {
      try {
        const fss = await this.feeStructuresService.getByIds(
          schoolId,
          [...feeStructureIds],
          context,
        );
        for (const fs of fss) {
          fsById.set(fs.feeStructureId, { name: fs.name, feeType: fs.feeType });
        }
        if (fsById.size < feeStructureIds.size) {
          this.logger.warn(
            `getProvenance: ${feeStructureIds.size - fsById.size}/${feeStructureIds.size} fee-structure ` +
              `referents missing for invoice ${invoiceId} — degrading to id-only`,
          );
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `getProvenance: fee-structure resolution failed for invoice ${invoiceId}: ` +
            `${message.slice(0, 200)} — degrading to id-only`,
        );
      }
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const agreementTitleById = new Map<string, string>();
    for (const id of agreementIds) {
      try {
        const agreement = await this.dynamoDBClient.getItem<BillingAgreementEntity>(
          client,
          context.tenantId,
          EntityKeyBuilder.agreement(schoolId, id),
        );
        if (agreement?.title) agreementTitleById.set(id, agreement.title);
        else {
          this.logger.warn(
            `getProvenance: agreement referent ${id} missing for invoice ${invoiceId} — id-only`,
          );
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `getProvenance: agreement lookup failed id=${id} invoice=${invoiceId}: ` +
            `${message.slice(0, 200)} — id-only`,
        );
      }
    }

    const ruleNameById = new Map<string, string>();
    for (const id of discountRuleIds) {
      try {
        const rule = await this.dynamoDBClient.getItem<DiscountRuleEntity>(
          client,
          context.tenantId,
          EntityKeyBuilder.discountRule(schoolId, id),
        );
        if (rule?.name) ruleNameById.set(id, rule.name);
        else {
          this.logger.warn(
            `getProvenance: discount-rule referent ${id} missing for invoice ${invoiceId} — id-only`,
          );
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `getProvenance: discount-rule lookup failed id=${id} invoice=${invoiceId}: ` +
            `${message.slice(0, 200)} — id-only`,
        );
      }
    }

    const provenanceLines: InvoiceProvenanceLineDto[] = lines.map((li) => {
      const source: InvoiceProvenanceLineDto['source'] = li.agreementId
        ? 'agreement'
        : li.isCustom
          ? 'custom'
          : 'fee_structure';

      const discount =
        li.discount > 0
          ? {
              amount: li.discount,
              ...(li.discountReason ? { reason: li.discountReason } : {}),
              ...(li.discountRuleId ? { discountRuleId: li.discountRuleId } : {}),
              ...(li.discountRuleId && ruleNameById.has(li.discountRuleId)
                ? { ruleName: ruleNameById.get(li.discountRuleId) }
                : {}),
            }
          : undefined;

      const base = { lineId: li.id, description: li.description, source };
      if (source === 'agreement') {
        return {
          ...base,
          agreementId: li.agreementId,
          ...(li.agreementVersion !== undefined
            ? { agreementVersion: li.agreementVersion }
            : {}),
          ...(agreementTitleById.has(li.agreementId as string)
            ? { agreementTitle: agreementTitleById.get(li.agreementId as string) }
            : {}),
          ...((li.suppressedFeeStructureIds?.length ?? 0) > 0
            ? {
                suppressedFeeStructures: (li.suppressedFeeStructureIds as string[]).map(
                  (id) => ({
                    id,
                    ...(fsById.has(id)
                      ? { name: fsById.get(id)!.name, feeType: fsById.get(id)!.feeType }
                      : {}),
                  }),
                ),
              }
            : {}),
          ...(discount ? { discount } : {}),
        };
      }
      if (source === 'custom') {
        return { ...base, ...(discount ? { discount } : {}) };
      }
      return {
        ...base,
        feeStructureId: li.feeStructureId,
        ...(li.feeStructureVersion !== undefined
          ? { feeStructureVersion: li.feeStructureVersion }
          : {}),
        ...(fsById.has(li.feeStructureId)
          ? { feeStructureName: fsById.get(li.feeStructureId)!.name }
          : {}),
        ...(discount ? { discount } : {}),
      };
    });

    // BH-1.2/1.3 — resolve agreement-bypass events into overrides[] from the
    // queryable audit rows. Best-effort: any failure (or no audit service
    // wired) degrades to an omitted overrides array, never a 5xx.
    const overrides = await this.resolveProvenanceOverrides(invoiceId, schoolId, context);

    return {
      invoiceId: entity.invoiceId,
      invoiceNumber: entity.invoiceNumber,
      ...(entity.feeOverrideMode ? { feeOverrideMode: entity.feeOverrideMode } : {}),
      ...(entity.agreementId ? { agreementId: entity.agreementId } : {}),
      ...(entity.agreementVersion !== undefined
        ? { agreementVersion: entity.agreementVersion }
        : {}),
      lines: provenanceLines,
      ...(overrides.length > 0 ? { overrides } : {}),
    };
  }

  private async resolveProvenanceOverrides(
    invoiceId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<InvoiceProvenanceOverrideDto[]> {
    if (!this.financeAuditService) return [];
    try {
      const rows = await this.financeAuditService.listAgreementBypassEventsForInvoice(
        invoiceId,
        schoolId,
        context,
      );
      return rows.map((row) => {
        const meta = (row.metadata ?? {}) as Record<string, unknown>;
        const agreementId = typeof meta.agreementId === 'string' ? meta.agreementId : '';
        const agreementTitle =
          typeof meta.agreementTitle === 'string' ? meta.agreementTitle : undefined;
        const requestedFeeStructureIds = Array.isArray(meta.requestedFeeStructureIds)
          ? (meta.requestedFeeStructureIds as unknown[]).filter(
              (x): x is string => typeof x === 'string',
            )
          : [];
        return {
          agreementId,
          ...(agreementTitle ? { agreementTitle } : {}),
          requestedFeeStructureIds,
          bypassedAt: row.occurredAt,
          operatorId: row.operatorId,
        };
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `getProvenance: agreement-bypass audit lookup failed for invoice ${invoiceId}: ` +
          `${message.slice(0, 200)} — overrides[] omitted`,
      );
      return [];
    }
  }

  async update(
    schoolId: string,
    invoiceId: string,
    dto: UpdateInvoiceDto,
    context: RequestContext,
  ): Promise<Invoice> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.invoice(schoolId, invoiceId);

    const existing = await this.dynamoDBClient.getItem<InvoiceEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) throw new NotFoundException(`Invoice ${invoiceId} not found`);

    // Validate status transitions
    if (dto.status) {
      this.validateStatusTransition(existing.status, dto.status);
      // FIN-5.3 — a cancel or write-off says why; the reason goes into the
      // status history and the audit row.
      if (this.isDeadStatus(dto.status) && !dto.reason) {
        throw new BadRequestException({
          code: FinanceErrors.STATUS_CHANGE_REASON_REQUIRED,
          message: `A reason is required to change invoice ${existing.invoiceNumber} to ${dto.status}.`,
          params: { to: dto.status },
        });
      }
      // F-18 (D-2): cancelling keeps the money a family paid against a charge
      // that no longer exists, and nothing records that it is owed back.
      // Payments are voided or refunded first. Write-off follows D-9 (FIN-5.10).
      if (dto.status === 'cancelled' && (existing.amountPaid ?? 0) > 0) {
        throw new ConflictException({
          code: FinanceErrors.INVOICE_HAS_PAYMENTS,
          message:
            `Invoice ${existing.invoiceNumber} holds ${existing.amountPaid} in payments. ` +
            'Void or refund the payments first, then cancel it.',
          params: { amountPaid: existing.amountPaid },
        });
      }
      if (dto.status === 'cancelled' && existing.status !== 'draft' && (await moneyRulesOn(context))) {
        await actDirectly(this.identityClient, schoolId, context, 'invoice_void');
      }
      if (dto.status === 'written_off') {
        await assertConcessionApprover(this.identityClient, schoolId, context, 'write_off');
      }
      if (dto.status === 'cancelled' && existing.status === 'overdue') {
        await assertConcessionApprover(this.identityClient, schoolId, context, 'cancel_overdue');
      }
    }

    const setParts: string[] = ['updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#v = #v + :one'];
    const exprValues: Record<string, any> = {
      ':updatedAt': new Date().toISOString(),
      ':updatedBy': context.userId,
      ':one': 1,
      ':currentVersion': existing.version,
    };
    const exprNames: Record<string, string> = { '#v': 'version' };

    // An overdue bill given a later date is not late any more; the sweep marks it again once that date passes.
    const revived = !dto.status && !!dto.dueDate && existing.status === 'overdue' && dto.dueDate >= await this.schoolToday(context)
      ? ((existing.amountPaid ?? 0) > 0 ? 'partially_paid' : 'issued')
      : undefined;
    const newStatus = dto.status ?? revived;

    if (newStatus) {
      setParts.push('#status = :newStatus');
      exprValues[':newStatus'] = newStatus;
      exprNames['#status'] = 'status';

      // Append to statusHistory (backward-compatible with existing invoices lacking the field)
      setParts.push('statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntry)');
      exprValues[':emptyList'] = [];
      exprValues[':historyEntry'] = [{
        from: existing.status,
        to: newStatus,
        changedAt: new Date().toISOString(),
        changedBy: context.userId,
        ...(dto.reason ? { reason: dto.reason } : {}),
      }];
    }
    // GSI1SK is INVOICE#{status}#{dueDate}: it moves when either does.
    if (newStatus || dto.dueDate) {
      setParts.push('gsi1sk = :gsi1sk');
      exprValues[':gsi1sk'] = GSIKeyBuilder.entitySort('INVOICE', `${newStatus ?? existing.status}#${dto.dueDate ?? existing.dueDate}`);
    }
    if (dto.status && this.isDeadStatus(dto.status)) {
      setParts.push('amountDue = :zero');
      exprValues[':zero'] = 0;
    }
    if (dto.notes !== undefined) {
      setParts.push('notes = :notes');
      exprValues[':notes'] = dto.notes;
    }
    if (dto.dueDate) {
      setParts.push('dueDate = :dueDate');
      exprValues[':dueDate'] = dto.dueDate;
    }

    const updateExpression = `SET ${setParts.join(', ')}`;
    const conditionExpression = '#v = :currentVersion';

    // A dead status on an invoice whose debit already reached the ledger
    // (issue() posts it) must reverse the outstanding receivable in the SAME
    // write — otherwise the school keeps chasing a cancelled invoice. The
    // reversal is a NEGATIVE debit, not a credit: a credit would inflate the
    // account's totalPaid and stamp lastPaymentDate (student-accounts.service
    // buildLedgerEntryTransactItems), and no money changed hands.
    let reversalItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
    if (
      dto.status &&
      this.isDeadStatus(dto.status) &&
      LEDGER_POSTED_STATUSES.has(existing.status) &&
      existing.amountDue > 0
    ) {
      const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
        client,
        context.tenantId,
        EntityKeyBuilder.billingAccount(schoolId, existing.studentId),
        { consistentRead: true },
      );
      // F-15: a posted invoice always has an account; cancelling without the
      // reversal would leave its debit in a balance nobody can find. Refuse,
      // write nothing, and surface it (FinanceDomainError{Code=…} via the filter).
      if (!account) {
        this.logger.error({
          action: 'invoice.account_missing_for_posted_invoice',
          invoiceId,
          studentId: existing.studentId,
          targetStatus: dto.status,
        });
        throw new InternalServerErrorException({
          code: FinanceErrors.ACCOUNT_MISSING_FOR_POSTED_INVOICE,
          message: `Invoice ${existing.invoiceNumber} is posted but its billing account is missing; nothing was changed`,
        });
      }
      reversalItems = (
        await this.studentAccountsService.buildLedgerEntryTransactItems(
          account,
          dto.status === 'written_off' ? 'write_off' : 'adjustment',
          invoiceId,
          `Invoice ${existing.invoiceNumber} ${dto.status === 'written_off' ? 'written off' : 'cancelled'}`,
          -existing.amountDue,
          0,
          context,
        )
      ).items;
    }

    // BH-1.1 — an agreement invoice moving to a DEAD status (issued→cancelled,
    // overdue→written_off, …) must release its per-term lock so the read-guard
    // and the atomic lock agree (a re-bill after cancel is legitimate). Route
    // the status Update + lock Delete through ONE transactWrite so a crash
    // can't orphan the lock; transactWrite returns no attributes, so re-get the
    // item for the response DTO. An update carrying a ledger reversal takes the
    // same transactional route for the same reason. Every other update keeps
    // the bare updateItem.
    const invoiceUpdateItem: NonNullable<TransactWriteCommandInput['TransactItems']>[number] = {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: updateExpression,
        ExpressionAttributeValues: exprValues,
        ExpressionAttributeNames: exprNames,
        ConditionExpression: conditionExpression,
      },
    };

    let updated: InvoiceEntity | null = null;
    const ending = !!dto.status && this.isDeadStatus(dto.status);
    const releaseItems = ending
      ? [...this.agreementLockDeleteItems(existing), ...(dto.status === 'cancelled' ? this.periodClaimDeleteItems(existing) : [])]
      : [];
    // FIN-4.4 — cancelling or writing off a posted invoice carries its audit
    // row in the same transaction. A draft never posted, so its cancel is not
    // a money change and keeps the bare update.
    const auditItems = ending && LEDGER_POSTED_STATUSES.has(existing.status)
      ? [buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
          action: dto.status === 'written_off' ? 'invoice.written_off' : 'invoice.cancelled',
          subjectType: 'INVOICE',
          subjectId: invoiceId,
          schoolId,
          studentId: existing.studentId,
          reason: dto.reason,
          amount: existing.amountDue,
          refs: { invoiceNumber: existing.invoiceNumber },
          before: { status: existing.status, amountDue: existing.amountDue, amountPaid: existing.amountPaid },
          after: { status: dto.status, ledgerReversed: reversalItems.length > 0 },
        }, context)]
      : [];
    if (releaseItems.length > 0 || reversalItems.length > 0 || auditItems.length > 0) {
      await this.dynamoDBClient.transactWrite(client, [invoiceUpdateItem, ...releaseItems, ...reversalItems, ...auditItems]);
    } else {
      updated = await this.dynamoDBClient.updateItem<InvoiceEntity>(
        client,
        context.tenantId,
        entityKey,
        updateExpression,
        exprValues,
        conditionExpression,
        exprNames,
      );
    }

    if (!updated) {
      const reread = await this.dynamoDBClient.getItem<InvoiceEntity>(
        client,
        context.tenantId,
        entityKey,
      );
      if (!reread) throw new NotFoundException(`Invoice ${invoiceId} not found`);
      updated = reread;
    }

    if (dto.status === 'cancelled') await this.withdrawCheck(invoiceId, context.tenantId);

    if (newStatus && newStatus !== existing.status) {
      this.eventsService.publishInvoiceStatusChanged(
        context.tenantId,
        schoolId,
        invoiceId,
        existing.status,
        newStatus,
      ).catch(err => this.logger.error(`Failed to publish InvoiceStatusChanged: ${err.message}`));
    }

    return invoiceEntityToDto(updated);
  }

  /**
   * Issue a draft invoice — transitions to 'issued' and posts to ledger.
   *
   * Sprint E.1a TOCTOU hardening (audit HIGH #2): pre-E.1a this method
   * did two SEPARATE writes — `update()` flipped the invoice status,
   * then `recordLedgerEntry` did its own `TransactWriteItems` for
   * ledger + account. If the second write failed (DDB blip, account
   * version drift), the invoice was `'issued'` with NO ledger entry —
   * a forensic mess at 1200 records. The pre-hardening shape was the
   * exact pattern that BUG-F3 fixed for `applyPayment` in Sprint C2.B.T4.
   *
   * Post-hardening: invoice status flip + ledger Put + account
   * balance/version Update commit as ONE 3-item `TransactWriteItems`.
   * Each carries a `ConditionExpression`: invoice still `'draft'`,
   * invoice version unchanged, account version unchanged. Any drift
   * fails the entire transaction atomically.
   *
   * Same `recordLedgerEntry → buildLedgerEntryTransactItems` shape that
   * `applyPayment` uses (Sprint C2.B.T4). The 3-item bundle is the same
   * pattern the operator's bulk-issue flow hits at scale after the
   * Sprint E worker creates drafts.
   */
  async issue(
    schoolId: string,
    invoiceId: string,
    context: RequestContext,
    opts: { overrideAgreement?: boolean; overrideReason?: string } = {},
  ): Promise<Invoice> {
    const entity = await this.getEntity(schoolId, invoiceId, context);

    if (entity.status !== 'draft') {
      throw new BadRequestException(
        `Cannot issue invoice in '${entity.status}' status. Only draft invoices can be issued.`,
      );
    }
    const bypass = await this.assertDraftNotCoveredByAgreement(entity, context, opts);

    return this.issueDraft(entity, context, bypass);
  }

  /**
   * FIN-AG.7 (ADR-AG-1 rule 6) — a catalog-priced draft whose fee types an
   * active agreement now covers would bill the family the catalog price
   * for fees the agreement prices. Issuing it is refused with 409
   * AGREEMENT_COVERS_DRAFT; the bypass is `overrideAgreement` under the
   * FIN-AG.6 rules (a reason, and never once the term is priced).
   */
  private async assertDraftNotCoveredByAgreement(
    entity: InvoiceEntity,
    context: RequestContext,
    opts: { overrideAgreement?: boolean; overrideReason?: string },
  ): Promise<DraftIssueBypass | undefined> {
    if (entity.agreementId) return undefined;
    const lines = (entity.lineItems ?? [])
      .filter((li) => !li.isCustom && !li.agreementId && li.feeType)
      .map((li) => ({ feeStructureId: li.feeStructureId, feeType: li.feeType as string }));
    if (lines.length === 0) return undefined;
    assertOverrideReason(opts);
    const decision = await this.planAgreementPricing(
      entity.schoolId,
      entity.studentId,
      entity.issuedDate,
      lines,
      opts.overrideAgreement,
      context,
      undefined,
      opts.overrideReason?.trim(),
    );
    if (decision.bypass) {
      const table = this.dynamoDBClient.getTableName();
      const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
        { Put: { TableName: table, Item: this.agreementOverrideAudit(decision.bypass, entity.schoolId, entity.studentId, entity.invoiceId, context) as unknown as Record<string, unknown> } },
      ];
      if (this.financeAuditService) {
        items.push(this.financeAuditService.buildAuditEventTransactItem(
          'finance.agreement.bypassed',
          {
            schoolId: entity.schoolId,
            studentId: entity.studentId,
            invoiceId: entity.invoiceId,
            metadata: {
              agreementId: decision.bypass.agreementId,
              requestedFeeStructureIds: decision.bypass.requestedFeeStructureIds,
              ...(decision.bypass.overrideReason ? { overrideReason: decision.bypass.overrideReason } : {}),
              on: 'issue',
            },
          },
          context,
        ));
      }
      // A draft written before period claims existed claims its fees now, so
      // the override cannot commit alongside an agreement invoice for the period.
      let periodClaimKeys: string[] = [];
      if (entity.billingPeriodKey && !entity.periodClaimKeys?.length) {
        const families = await this.feeStructuresService.getFeeFamilies(
          entity.schoolId,
          lines.map((l) => ({ feeStructureId: l.feeStructureId, academicYear: entity.academicYear })),
          context,
        );
        periodClaimKeys = [...new Set(lines.map((l) => EntityKeyBuilder.invoicePeriodClaim(
          entity.schoolId,
          entity.studentId,
          periodClaimFeeId(l.feeStructureId, families),
          periodClaimPeriod(claimPeriodKeyOf(entity)!, !!entity.enrollmentId, entity.academicYear),
        )))];
      }
      return { items, periodClaimKeys };
    }
    const coveredIds = new Set([
      ...(decision.plan?.suppressedFeeStructureIds ?? []),
      ...(decision.alreadyPriced?.feeStructureIds ?? []),
    ]);
    if (coveredIds.size === 0) return undefined;
    const agreementId = decision.plan?.agreementId ?? decision.alreadyPriced!.agreementId;
    throw new ConflictException({
      code: FinanceErrors.AGREEMENT_COVERS_DRAFT,
      message:
        `Draft ${entity.invoiceNumber} bills fees at the catalog price that an active family agreement now covers. ` +
        'Cancel the draft and generate the invoice again, or pass overrideAgreement with a reason.',
      agreementId,
      invoiceId: entity.invoiceId,
      feeStructureIds: [...coveredIds],
    });
  }

  /**
   * The issuing write for a draft the caller has already read (or just saved).
   *
   * The balance brought forward is the account balance read for THIS attempt,
   * before the invoice's own debit: it is written by the same transaction
   * whose account Update is conditioned on that read's version. If a payment
   * or another invoice moves the account first, the transaction fails, the
   * account is read again and the figure is taken again, so what is printed
   * is always what the family owed at the instant of issue.
   */
  private async issueDraft(entity: InvoiceEntity, context: RequestContext, bypass?: DraftIssueBypass): Promise<Invoice> {
    assertNoNegativeAmounts(entity);
    const schoolId = entity.schoolId;
    const invoiceId = entity.invoiceId;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const accountKey = EntityKeyBuilder.billingAccount(schoolId, entity.studentId);
    const newStatus: InvoiceEntity['status'] = 'issued';
    const claimKeys = bypass?.periodClaimKeys ?? [];

    for (let attempt = 1; ; attempt++) {
      // F-15: a consistent read, and an account created when there is none, so
      // an issued invoice always posts its debit. An eventually consistent
      // miss right after the account was created used to issue it with no
      // ledger entry, leaving the balance short of the invoice.
      const account =
        (await this.dynamoDBClient.getItem<BillingAccountEntity>(client, context.tenantId, accountKey, {
          consistentRead: true,
        })) ??
        (await this.studentAccountsService.getOrCreate(schoolId, entity.studentId, entity.studentName, context));

      const now = new Date().toISOString();
      const historyEntry = {
        from: entity.status,
        to: newStatus,
        changedAt: now,
        changedBy: context.userId,
      };
      const broughtForward =
        account && entity.includeBalanceBroughtForward !== false
          ? Math.round(account.balance * 100) / 100
          : 0;
      const memo =
        broughtForward > 0
          ? { balanceBroughtForward: broughtForward, balanceBroughtForwardAsOf: now }
          : {};

      // Items (2) + (3): ledger Put + account Update via the canonical
      // builder so the account-version check + balance math stay in one place.
      const { ledgerEntry, items: ledgerItems } =
        await this.studentAccountsService.buildLedgerEntryTransactItems(
          account,
          'invoice',
          invoiceId,
          `Invoice ${entity.invoiceNumber} issued`,
          entity.grandTotal,
          0,
          context,
        );
      const postedDate = ledgerEntry.date;

      // Item (1): Invoice status flip, version-guarded + status-guarded.
      const invoiceUpdate: NonNullable<TransactWriteCommandInput['TransactItems']>[number] = {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: entity.tenantId, entityKey: entity.entityKey },
          UpdateExpression:
            'SET #status = :issued, gsi1sk = :gsi1sk, postedDate = :postedDate, updatedAt = :now, updatedBy = :by, ' +
            'statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntry), ' +
            '#v = #v + :one' +
            (broughtForward > 0
              ? ', balanceBroughtForward = :broughtForward, balanceBroughtForwardAsOf = :now'
              : '') +
            (claimKeys.length > 0 ? ', periodClaimKeys = :periodClaimKeys' : ''),
          ExpressionAttributeValues: {
            ':issued': newStatus,
            ':draft': 'draft',
            ':gsi1sk': GSIKeyBuilder.entitySort('INVOICE', `${newStatus}#${entity.dueDate}`),
            ':postedDate': postedDate,
            ':now': now,
            ':by': context.userId,
            ':one': 1,
            ':currentVersion': entity.version,
            ':emptyList': [],
            ':historyEntry': [historyEntry],
            ...(broughtForward > 0 ? { ':broughtForward': broughtForward } : {}),
            ...(claimKeys.length > 0 ? { ':periodClaimKeys': claimKeys } : {}),
          },
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ConditionExpression: '#status = :draft AND #v = :currentVersion',
        },
      };


      const auditItem = buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'invoice.issued',
        subjectType: 'INVOICE',
        subjectId: invoiceId,
        schoolId,
        studentId: entity.studentId,
        amount: entity.grandTotal,
        refs: { invoiceNumber: entity.invoiceNumber },
        before: { status: entity.status },
        after: { status: newStatus },
      }, context);

      const claimItems = claimKeys.map((key) => ({
        Put: {
          TableName: this.dynamoDBClient.getTableName(),
          Item: { tenantId: entity.tenantId, entityKey: key, entityType: 'INVOICE_PERIOD', invoiceId, createdAt: now },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      }));
      const claimStart = 1 + ledgerItems.length + 1;
      try {
        await this.dynamoDBClient.transactWrite(client, [invoiceUpdate, ...ledgerItems, auditItem, ...claimItems, ...(bypass?.items ?? [])]);
      } catch (err: any) {
        const reasons: Array<{ Code?: string }> = err?.CancellationReasons ?? [];
        if (claimItems.some((_, i) => reasons[claimStart + i]?.Code === 'ConditionalCheckFailed')) {
          throw new ConflictException({
            code: 'DUPLICATE_PERIOD',
            message: 'Another invoice already bills these fees for this billing period; nothing was issued. Refresh to see it.',
          });
        }
        if (attempt < ISSUE_MAX_ATTEMPTS && this.onlyAccountMoved(err)) {
          await new Promise(resolve => setTimeout(resolve, 20 * attempt + Math.random() * 30));
          continue;
        }
        throw err;
      }

      this.publishIssued(context, schoolId, invoiceId, entity.status, newStatus);

      // Return the post-transition entity shape. We avoid an extra GetItem
      // by composing locally — the transactional write guarantees the
      // values we project here are the committed ones.
      return invoiceEntityToDto({
        ...entity,
        ...memo,
        status: newStatus,
        postedDate,
        version: entity.version + 1,
        updatedAt: now,
        updatedBy: context.userId,
        gsi1sk: GSIKeyBuilder.entitySort('INVOICE', `${newStatus}#${entity.dueDate}`),
        statusHistory: [...(entity.statusHistory ?? []), historyEntry],
        ...(claimKeys.length > 0 ? { periodClaimKeys: claimKeys } : {}),
      });
    }
  }

  /**
   * True when a cancelled issuing transaction failed on the account items
   * and NOT on the invoice: another write moved the student's account between
   * the read and the write. A failed invoice condition (no longer a draft, or
   * edited meanwhile) is not retried.
   */
  private onlyAccountMoved(err: any): boolean {
    if ((err?.name ?? '') !== 'TransactionCanceledException') return false;
    const reasons = (err?.CancellationReasons as { Code?: string }[] | undefined) ?? [];
    const failed = (i: number) => (reasons[i]?.Code ?? 'None') !== 'None';
    return reasons.length > 1 && !failed(0) && reasons.slice(1).some((_, i) => failed(i + 1));
  }

  private publishIssued(
    context: RequestContext,
    schoolId: string,
    invoiceId: string,
    from: string,
    to: string,
  ): void {
    this.eventsService
      .publishInvoiceStatusChanged(
        context.tenantId,
        schoolId,
        invoiceId,
        from,
        to,
      )
      .catch((err) =>
        this.logger.error(`Failed to publish InvoiceStatusChanged: ${err.message}`),
      );
  }

  /**
   * Apply payment to an invoice — updates amountPaid, amountDue, and status.
   * Only allows payments on invoices in payable statuses.
   */
  /**
   * Sprint C2.B.T4 — build the apply-payment Update TransactItem WITHOUT
   * executing it. Lets `PaymentsService.recordManualPayment` and
   * `completePayment` fold the invoice update into a single
   * TransactWriteItems alongside the Payment Put + LedgerEntry Put +
   * BillingAccount Update — closing the BUG-F3 silent-failure window.
   *
   * Pre-Sprint C2.T4 the invoice status precondition was a read-time
   * guard (a TOCTOU window where status could change between the read
   * and the write). The transactional version below adds the status
   * check as a `ConditionExpression`, so concurrent state drift fails
   * the entire transaction loud and atomic.
   *
   * Caller passes the pre-fetched `invoice` so the build doesn't issue
   * its own GetItem (cheap; the caller already needs the invoice for
   * amount + currency validation upstream).
   */
  buildApplyPaymentTransactItem(
    invoice: InvoiceEntity,
    paymentAmount: number,
    context: RequestContext,
    discount?: CounterDiscountPlan,
  ): {
    item: NonNullable<TransactWriteCommandInput['TransactItems']>[number];
    newStatus: InvoiceEntity['status'];
    newAmountPaid: number;
    newAmountDue: number;
    newGrandTotal: number;
  } {
    // Read-time guard for callers that want to fail fast with a 400 before
    // building the transaction (e.g. a status drift that's already visible
    // at GetItem time). The transaction itself ALSO carries the status as
    // a ConditionExpression so a concurrent change between this build and
    // the transactWrite still rejects atomically.
    const payableStatuses = ['issued', 'partially_paid', 'overdue'] as const;
    if (!payableStatuses.includes(invoice.status as typeof payableStatuses[number])) {
      throw new BadRequestException(
        `Cannot apply payment to invoice in '${invoice.status}' status. Invoice must be issued, partially_paid, or overdue.`,
      );
    }

    const newAmountPaid = addMoney(invoice.amountPaid, paymentAmount);
    const newGrandTotal = discount ? discount.grandTotal : invoice.grandTotal;
    // FIN-5.4 — a credit lowers the charge for good: recomputing from the
    // payments alone would bill it again (F-01).
    const newAmountDue = invoiceAmountDue(newGrandTotal, newAmountPaid, invoiceAmountCredited(invoice));
    // #1484 — a discount with no money behind it settles the status as a
    // charge adjustment does: never partially paid by a discount alone.
    const newStatus: InvoiceEntity['status'] = cmpMoney(paymentAmount, 0) > 0
      ? (newAmountDue <= 0 ? 'paid' : 'partially_paid')
      : cmpMoney(newAmountDue, 0) <= 0
        ? 'paid'
        : invoice.status === 'overdue' ? 'overdue' : settledStatus(newAmountPaid, newAmountDue);
    const statusChanged = newStatus !== invoice.status;
    const writeHistory = !discount || cmpMoney(paymentAmount, 0) > 0 || statusChanged;
    const now = new Date().toISOString();

    const values: Record<string, unknown> = {
      ':amountPaid': newAmountPaid,
      ':amountDue': newAmountDue,
      ':newStatus': newStatus,
      ':now': now,
      ':gsi1sk': GSIKeyBuilder.entitySort('INVOICE', `${newStatus}#${invoice.dueDate}`),
      ':one': 1,
      ':currentVersion': invoice.version,
      ':issued': 'issued',
      ':partially_paid': 'partially_paid',
      ':overdue': 'overdue',
    };
    const names: Record<string, string> = { '#status': 'status', '#v': 'version' };
    let expression = 'SET amountPaid = :amountPaid, amountDue = :amountDue, #status = :newStatus, updatedAt = :now, gsi1sk = :gsi1sk, #v = #v + :one';
    if (writeHistory) {
      expression += ', statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntry)';
      values[':emptyList'] = [];
      values[':historyEntry'] = [
        {
          from: invoice.status,
          to: newStatus,
          changedAt: now,
          changedBy: context.userId,
          ...(discount && cmpMoney(paymentAmount, 0) <= 0 ? { reason: discount.entries[0]?.reason } : {}),
        },
      ];
    }
    if (discount) {
      expression += ', #li = :li, #dt = :dt, #tt = :tt, #gt = :gt'
        + ', #cd = list_append(if_not_exists(#cd, :emptyList), :cd)'
        + (discount.taxSummary ? ', #ts = :ts' : '');
      Object.assign(names, { '#li': 'lineItems', '#dt': 'discountTotal', '#tt': 'taxTotal', '#gt': 'grandTotal', '#cd': 'counterDiscounts' });
      Object.assign(values, {
        ':li': discount.lineItems,
        ':dt': discount.discountTotal,
        ':tt': discount.taxTotal,
        ':gt': discount.grandTotal,
        ':cd': discount.entries,
        ':emptyList': [],
      });
      if (discount.taxSummary) {
        names['#ts'] = 'taxSummary';
        values[':ts'] = discount.taxSummary;
      }
    }

    return {
      item: {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: invoice.tenantId, entityKey: invoice.entityKey },
          UpdateExpression: expression,
          ExpressionAttributeValues: values,
          ExpressionAttributeNames: names,
          ConditionExpression:
            '#v = :currentVersion AND #status IN (:issued, :partially_paid, :overdue)',
        },
      },
      newStatus,
      newAmountPaid,
      newAmountDue,
      newGrandTotal,
    };
  }

  /**
   * Standalone wrapper: apply a payment to an invoice (fetches + builds +
   * executes). Used by callers that don't fold into a larger transaction.
   *
   * After Sprint C2.B.T4 the canonical payment flow uses
   * `buildApplyPaymentTransactItem` directly so payment + invoice +
   * ledger + account writes all commit together. This wrapper remains for
   * any future caller (and for symmetry with `recordLedgerEntry`).
   */
  async applyPayment(
    schoolId: string,
    invoiceId: string,
    paymentAmount: number,
    context: RequestContext,
  ): Promise<InvoiceEntity> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.invoice(schoolId, invoiceId);

    const invoice = await this.dynamoDBClient.getItem<InvoiceEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);

    const { item, newAmountPaid, newAmountDue, newStatus } = this.buildApplyPaymentTransactItem(
      invoice,
      paymentAmount,
      context,
    );
    await this.dynamoDBClient.transactWrite(client, [item]);

    // Re-fetch the post-update entity for the standalone caller's return value.
    return {
      ...invoice,
      amountPaid: newAmountPaid,
      amountDue: newAmountDue,
      status: newStatus,
      version: invoice.version + 1,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * #502 A2 — derive the post-reversal status + receivable for a void/refund.
   *
   * A cancelled / written_off invoice has ended its financial life, so a
   * reversal on it may only unwind `amountPaid`. Deriving the status from the
   * payment totals alone resurrected such an invoice to `issued` and re-raised
   * the receivable the school deliberately closed — an operator voiding a
   * bounced cheque weeks after a cancel silently re-billed the family.
   *
   * `lifecycleEnded` tells the caller to omit `amountDue`, `#status`, `gsi1sk`
   * and the `statusHistory` append from the write entirely: the lifecycle
   * fields are left byte-identical rather than rewritten to their own values,
   * and no no-op `cancelled → cancelled` entry pollutes the audit trail. The
   * pre-existing receivable is preserved as-is rather than recomputed, so a
   * reversal never corrects nor worsens rows written before this fix.
   */
  private deriveReversalOutcome(
    invoice: InvoiceEntity,
    newAmountPaid: number,
    grandTotal = invoice.grandTotal,
  ): { newStatus: string; newAmountDue: number; lifecycleEnded: boolean } {
    if (this.isDeadStatus(invoice.status)) {
      return { newStatus: invoice.status, newAmountDue: invoice.amountDue, lifecycleEnded: true };
    }

    const newAmountDue = invoiceAmountDue(grandTotal, newAmountPaid, invoiceAmountCredited(invoice));
    return { newStatus: settledStatus(newAmountPaid, newAmountDue), newAmountDue, lifecycleEnded: false };
  }

  /**
   * The Update that takes a reversed payment back off an invoice: lowers
   * `amountPaid` and re-derives status and `amountDue`. Returned unexecuted
   * so a void or refund writes it in the same transaction as the payment and
   * the ledger.
   */
  buildReversePaymentTransactItem(
    invoice: InvoiceEntity,
    reversalAmount: number,
    context: RequestContext,
    opts: { counterDiscountsOf?: string } = {},
  ): {
    item: NonNullable<TransactWriteCommandInput['TransactItems']>[number];
    newStatus: string;
    newAmountPaid: number;
    newAmountDue: number;
    /** #1484 — what the voided payment's counter discounts put back on the total. */
    discountRestored: number;
  } {
    const newAmountPaid = Math.max(0, subMoney(invoice.amountPaid, reversalAmount));
    // #1484 — a void takes the payment's counter discounts back off a live
    // invoice. A closed one keeps them: re-raising its total would bill a
    // charge the school closed (#502 A2).
    const discountReversal = opts.counterDiscountsOf && !this.isDeadStatus(invoice.status)
      ? reverseCounterDiscount(invoice, opts.counterDiscountsOf)
      : null;
    const derived = this.deriveReversalOutcome(
      invoice,
      newAmountPaid,
      discountReversal ? discountReversal.grandTotal : invoice.grandTotal,
    );
    const { newAmountDue, lifecycleEnded } = derived;
    // A discount-only entry put no money on the invoice: voiding it gives an
    // overdue invoice its overdue status back.
    const newStatus = discountReversal
      && cmpMoney(reversalAmount, 0) <= 0
      && discountReversal.statusBefore === 'overdue'
      && cmpMoney(newAmountDue, 0) > 0
      ? 'overdue'
      : derived.newStatus;

    const now = new Date().toISOString();

    const expressionValues: Record<string, unknown> = {
      ':amountPaid': Math.round(newAmountPaid * 100) / 100,
      ':now': now,
      ':one': 1,
      ':currentVersion': invoice.version,
      ':expectedStatus': invoice.status,
    };

    if (!lifecycleEnded) {
      expressionValues[':amountDue'] = Math.round(Math.max(0, newAmountDue) * 100) / 100;
      expressionValues[':newStatus'] = newStatus;
      expressionValues[':gsi1sk'] = GSIKeyBuilder.entitySort(
        'INVOICE',
        `${newStatus}#${invoice.dueDate}`,
      );
      expressionValues[':emptyList'] = [];
      expressionValues[':historyEntry'] = [
        { from: invoice.status, to: newStatus, changedAt: now, changedBy: context.userId },
      ];
    }

    const names: Record<string, string> = { '#status': 'status', '#v': 'version' };
    let expression = lifecycleEnded
      ? 'SET amountPaid = :amountPaid, updatedAt = :now, #v = #v + :one'
      : 'SET amountPaid = :amountPaid, amountDue = :amountDue, #status = :newStatus, updatedAt = :now, gsi1sk = :gsi1sk, #v = #v + :one, statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntry)';
    if (discountReversal) {
      expression += ', #li = :li, #dt = :dt, #tt = :tt, #gt = :gt, #cd = :cd' + (discountReversal.taxSummary ? ', #ts = :ts' : '');
      Object.assign(names, { '#li': 'lineItems', '#dt': 'discountTotal', '#tt': 'taxTotal', '#gt': 'grandTotal', '#cd': 'counterDiscounts' });
      Object.assign(expressionValues, {
        ':li': discountReversal.lineItems,
        ':dt': discountReversal.discountTotal,
        ':tt': discountReversal.taxTotal,
        ':gt': discountReversal.grandTotal,
        ':cd': discountReversal.remaining,
      });
      if (discountReversal.taxSummary) {
        names['#ts'] = 'taxSummary';
        expressionValues[':ts'] = discountReversal.taxSummary;
      }
    }

    return {
      item: {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: invoice.tenantId, entityKey: invoice.entityKey },
          UpdateExpression: expression,
          ExpressionAttributeValues: expressionValues,
          ExpressionAttributeNames: names,
          ConditionExpression: '#v = :currentVersion AND #status = :expectedStatus',
        },
      },
      newStatus,
      newAmountPaid: Math.round(newAmountPaid * 100) / 100,
      newAmountDue: lifecycleEnded ? newAmountDue : Math.round(Math.max(0, newAmountDue) * 100) / 100,
      discountRestored: discountReversal?.restored ?? 0,
    };
  }

  /**
   * FIN-5.5 — the invoice Update that lowers a charge: `amountCredited` grows
   * by the adjustment, `amountPaid` shrinks by `paidReduction` (a refund with
   * adjustment, FIN-5.7), and `amountDue` and the status follow. A charge
   * lowered to nothing owing is `paid`; an overdue one still owing stays
   * overdue. Returned unexecuted, for the caller's transaction.
   */
  buildChargeCreditTransactItem(
    invoice: InvoiceEntity,
    adjustment: InvoiceAdjustment,
    context: RequestContext,
    opts: { paidReduction?: number } = {},
  ): {
    item: NonNullable<TransactWriteCommandInput['TransactItems']>[number];
    newStatus: InvoiceEntity['status'];
    newAmountPaid: number;
    newAmountCredited: number;
    newAmountDue: number;
  } {
    const newAmountPaid = subMoney(invoice.amountPaid, opts.paidReduction ?? 0);
    const newAmountCredited = addMoney(invoiceAmountCredited(invoice), adjustment.amount);
    const newAmountDue = invoiceAmountDue(invoice.grandTotal, newAmountPaid, newAmountCredited);
    const newStatus: InvoiceEntity['status'] = cmpMoney(newAmountDue, 0) <= 0
      ? 'paid'
      : invoice.status === 'overdue' ? 'overdue' : settledStatus(newAmountPaid, newAmountDue);
    const statusChanged = newStatus !== invoice.status;

    const values: Record<string, unknown> = {
      ':amountPaid': newAmountPaid,
      ':amountCredited': newAmountCredited,
      ':amountDue': newAmountDue,
      ':newStatus': newStatus,
      ':gsi1sk': GSIKeyBuilder.entitySort('INVOICE', `${newStatus}#${invoice.dueDate}`),
      ':now': adjustment.createdAt,
      ':one': 1,
      ':emptyList': [],
      ':adjustment': [adjustment],
      ':currentVersion': invoice.version,
      ':expectedStatus': invoice.status,
    };
    if (statusChanged) {
      values[':historyEntry'] = [
        { from: invoice.status, to: newStatus, changedAt: adjustment.createdAt, changedBy: context.userId, reason: adjustment.reason },
      ];
    }

    return {
      item: {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: invoice.tenantId, entityKey: invoice.entityKey },
          UpdateExpression:
            'SET amountPaid = :amountPaid, amountCredited = :amountCredited, amountDue = :amountDue, '
            + '#status = :newStatus, gsi1sk = :gsi1sk, updatedAt = :now, #v = #v + :one, '
            + 'adjustments = list_append(if_not_exists(adjustments, :emptyList), :adjustment)'
            + (statusChanged ? ', statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntry)' : ''),
          ExpressionAttributeValues: values,
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ConditionExpression: '#v = :currentVersion AND #status = :expectedStatus',
        },
      },
      newStatus,
      newAmountPaid,
      newAmountCredited,
      newAmountDue,
    };
  }

  /**
   * FIN-5.5 — lower an issued charge (D-3 "price reduced"). One transaction:
   * the invoice (`amountCredited += amount`), a ledger `adjustment` with a
   * NEGATIVE debit (no money moved, so `totalPaid` is untouched), the
   * account, the audit row and the idempotency sentinel. At most what is
   * still due can be taken off. Off unless FINANCE_CHARGE_ADJUSTMENTS_ENABLED.
   */
  async adjustCharge(
    schoolId: string,
    invoiceId: string,
    dto: CreateChargeAdjustmentDto,
    context: RequestContext,
  ): Promise<Invoice> {
    if (!(await financeSwitchOn('finChargeAdjustments', context.tenantId))) {
      throw new NotFoundException({
        code: FinanceErrors.CHARGE_ADJUSTMENTS_DISABLED,
        message: 'Charge adjustments are not enabled.',
      });
    }
    await assertConcessionApprover(this.identityClient, schoolId, context, 'charge_adjustment');

    const hash = requestHash({ invoiceId, amount: dto.amount, reason: dto.reason });
    const replayed = await this.replayChargeAdjustment(schoolId, dto.idempotencyKey, hash, context);
    if (replayed) return replayed;

    const { invoice, account } = await this.readAdjustableInvoice(schoolId, invoiceId, dto.amount, context);
    const adjustment: InvoiceAdjustment = {
      id: uuid(),
      amount: dto.amount,
      reason: dto.reason,
      source: 'charge_adjustment',
      createdAt: new Date().toISOString(),
      createdBy: context.userId,
    };
    const { items: adjustmentItems, credit } = await this.buildChargeAdjustmentItems(invoice, account, adjustment, {}, context);
    const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      ...adjustmentItems,
      {
        Put: {
          TableName: this.dynamoDBClient.getTableName(),
          Item: createAdjustmentIdempotencySentinel(context.tenantId, schoolId, {
            idempotencyKey: dto.idempotencyKey,
            invoiceId,
            adjustmentId: adjustment.id,
            requestHash: hash,
            userId: context.userId,
          }) as unknown as Record<string, unknown>,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
    ];

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    try {
      await this.dynamoDBClient.transactWrite(client, items);
    } catch (err: any) {
      if ((err?.name ?? '') !== 'TransactionCanceledException') throw err;
      const reasons = (err?.CancellationReasons as { Code?: string }[] | undefined) ?? [];
      if (reasons[items.length - 1]?.Code === 'ConditionalCheckFailed') {
        const again = await this.replayChargeAdjustment(schoolId, dto.idempotencyKey, hash, context);
        if (again) return again;
      }
      const detail = reasons.map((r, i) => `op_${i}=${r?.Code ?? 'OK'}`).join(', ');
      this.logger.warn({ action: 'invoice.charge_adjustment_cancelled', invoiceId, schoolId, detail });
      throw new ConflictException({
        code: FinanceErrors.CONCURRENT_UPDATE,
        message: `Adjustment rolled back: nothing was changed. Reasons: ${detail}. Please retry.`,
      });
    }

    this.logger.log({ action: 'invoice.charge_adjusted', invoiceId, schoolId, amount: dto.amount, adjustmentId: adjustment.id });
    return this.afterChargeAdjusted(schoolId, invoice, adjustment, credit, context);
  }

  /**
   * FIN-5.5 — the invoice and its billing account for a charge adjustment,
   * read consistently. Refuses an invoice that is not issued, partially paid
   * or overdue, an amount above what is due, and a posted invoice whose
   * account is missing. `check` runs on the invoice before the account read.
   */
  async readAdjustableInvoice(
    schoolId: string,
    invoiceId: string,
    amount: number,
    context: RequestContext,
    check?: (invoice: InvoiceEntity) => void,
  ): Promise<{ invoice: InvoiceEntity; account: BillingAccountEntity }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const invoice = await this.dynamoDBClient.getItem<InvoiceEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.invoice(schoolId, invoiceId),
      { consistentRead: true },
    );
    if (!invoice) throw new NotFoundException({ code: FinanceErrors.INVOICE_NOT_FOUND, message: `Invoice ${invoiceId} not found` });

    if (!LEDGER_POSTED_STATUSES.has(invoice.status)) {
      throw new BadRequestException({
        code: FinanceErrors.INVOICE_NOT_ADJUSTABLE,
        message: `Cannot adjust the charge of a ${invoice.status} invoice. It must be issued, partially paid or overdue.`,
        params: { status: invoice.status },
      });
    }
    if (cmpMoney(amount, invoice.amountDue) > 0) {
      throw new BadRequestException({
        code: FinanceErrors.ADJUSTMENT_EXCEEDS_AMOUNT_DUE,
        message: `The adjustment (${amount}) is more than the amount due (${invoice.amountDue}).`,
        params: { amount, amountDue: invoice.amountDue },
      });
    }
    check?.(invoice);

    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.billingAccount(schoolId, invoice.studentId),
      { consistentRead: true },
    );
    if (!account) {
      this.logger.error({ action: 'invoice.account_missing_for_posted_invoice', invoiceId, studentId: invoice.studentId });
      throw new InternalServerErrorException({
        code: FinanceErrors.ACCOUNT_MISSING_FOR_POSTED_INVOICE,
        message: `Invoice ${invoice.invoiceNumber} is posted but its billing account is missing; nothing was changed`,
      });
    }

    return { invoice, account };
  }

  /**
   * FIN-5.5 — the items that lower a charge: the invoice Update, a ledger
   * `adjustment` with a NEGATIVE debit and its one account Update, and the
   * `invoice.charge_adjusted` audit row. The caller adds its own items (an
   * idempotency sentinel, a credit note) and writes them in one transaction.
   */
  async buildChargeAdjustmentItems(
    invoice: InvoiceEntity,
    account: BillingAccountEntity,
    adjustment: InvoiceAdjustment,
    refs: Record<string, string>,
    context: RequestContext,
  ): Promise<{
    items: NonNullable<TransactWriteCommandInput['TransactItems']>;
    credit: ReturnType<InvoicesService['buildChargeCreditTransactItem']>;
  }> {
    const credit = this.buildChargeCreditTransactItem(invoice, adjustment, context);
    const ledger = await this.studentAccountsService.buildCompositeLedgerTransactItems(
      account,
      [{
        entryType: 'adjustment',
        referenceId: invoice.invoiceId,
        description: `Charge on invoice ${invoice.invoiceNumber} lowered: ${adjustment.reason}`,
        debit: -adjustment.amount,
        credit: 0,
      }],
      context,
    );
    return {
      credit,
      items: [
        credit.item,
        ...ledger.items,
        buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
          action: 'invoice.charge_adjusted',
          subjectType: 'INVOICE',
          subjectId: invoice.invoiceId,
          schoolId: invoice.schoolId,
          studentId: invoice.studentId,
          reason: adjustment.reason,
          amount: adjustment.amount,
          refs: { invoiceNumber: invoice.invoiceNumber, adjustmentId: adjustment.id, ...refs },
          before: { status: invoice.status, amountDue: invoice.amountDue, amountCredited: invoiceAmountCredited(invoice) },
          after: { status: credit.newStatus, amountDue: credit.newAmountDue, amountCredited: credit.newAmountCredited },
        }, context),
      ],
    };
  }

  /** FIN-5.5 — after the adjustment committed: the status event, and the invoice as it now stands. */
  afterChargeAdjusted(
    schoolId: string,
    invoice: InvoiceEntity,
    adjustment: InvoiceAdjustment,
    credit: ReturnType<InvoicesService['buildChargeCreditTransactItem']>,
    context: RequestContext,
  ): Invoice {
    if (credit.newStatus !== invoice.status) {
      this.eventsService.publishInvoiceStatusChanged(context.tenantId, schoolId, invoice.invoiceId, invoice.status, credit.newStatus)
        .catch(e => this.logger.error(`Failed to publish InvoiceStatusChanged: ${e.message}`));
    }
    return invoiceEntityToDto({
      ...invoice,
      amountPaid: credit.newAmountPaid,
      amountCredited: credit.newAmountCredited,
      amountDue: credit.newAmountDue,
      status: credit.newStatus,
      adjustments: [...(invoice.adjustments ?? []), adjustment],
      version: invoice.version + 1,
      updatedAt: adjustment.createdAt,
    });
  }

  /**
   * FIN-5.5 — the response for an adjustment key already used: the invoice
   * as it stands now. The same key for another invoice, amount or reason is
   * refused. Null when the key is unused.
   */
  private async replayChargeAdjustment(
    schoolId: string,
    idempotencyKey: string,
    hash: string,
    context: RequestContext,
  ): Promise<Invoice | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sentinel = await this.dynamoDBClient.getItem<AdjustmentIdempotencySentinel>(
      client,
      context.tenantId,
      EntityKeyBuilder.adjustmentIdempotency(schoolId, idempotencyKey),
    );
    if (!sentinel) return null;
    if (sentinel.requestHash !== hash) {
      throw new ConflictException({
        code: FinanceErrors.IDEMPOTENCY_KEY_REUSED,
        message: 'This idempotency key already posted a different adjustment. Send a new key for a changed adjustment.',
        params: { invoiceId: sentinel.invoiceId, adjustmentId: sentinel.adjustmentId },
      });
    }
    const invoice = await this.dynamoDBClient.getItem<InvoiceEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.invoice(schoolId, sentinel.invoiceId),
    );
    if (!invoice) return null;
    this.logger.log({ action: 'invoice.charge_adjustment_idempotent_replay', schoolId, invoiceId: sentinel.invoiceId, adjustmentId: sentinel.adjustmentId });
    return invoiceEntityToDto(invoice);
  }

  /**
   * Bulk Ops Sprint C.3 — resolve a bulk-generate payload (legacy flat,
   * tagged `students`, or tagged `grades`) into a deduped studentIds[].
   *
   * The `grades` mode bills the ACTIVE students in the grades (every grade
   * for the `ALL` sentinel), read once from academics. A roster that cannot
   * be read fails the request (503 STUDENT_ROSTER_UNAVAILABLE from the
   * identity client): a batch that silently lost a whole grade would look
   * complete to the operator.
   *
   * Hard cap 5000 students total — beyond this, throws
   * PayloadTooLargeException. Sprint E adds the async path for larger
   * sets; this sync path is for ≤25.
   */
  async resolveStudentIdsForBulkGenerate(
    schoolId: string,
    dto: {
      selectionMode?: 'students' | 'grades';
      studentIds?: string[];
      gradeLevels?: string[];
    },
    context: RequestContext,
  ): Promise<string[]> {
    // Legacy flat shape — no discriminator, plain studentIds[].
    if (!dto.selectionMode && Array.isArray(dto.studentIds)) {
      return [...new Set(dto.studentIds)];
    }

    if (dto.selectionMode === 'students') {
      const ids = dto.studentIds ?? [];
      if (ids.length === 0) {
        throw new BadRequestException('selectionMode=students requires non-empty studentIds');
      }
      return [...new Set(ids)];
    }

    if (dto.selectionMode === 'grades') {
      const grades = dto.gradeLevels ?? [];
      if (grades.length === 0) {
        throw new BadRequestException('selectionMode=grades requires non-empty gradeLevels');
      }
      const isAllSentinel = grades.length === 1 && grades[0] === 'ALL';
      const merged = new Set(
        await this.identityClient.getStudentIdsByGrade(schoolId, isAllSentinel ? undefined : grades, context),
      );

      if (merged.size === 0) {
        throw new BadRequestException(
          `No active students resolved for gradeLevels=[${grades.join(',')}]. ` +
            `Check that students are enrolled and active at the matching grade(s).`,
        );
      }
      if (merged.size > 5000) {
        throw new BadRequestException(
          `Bulk-generate cap exceeded: resolved ${merged.size} students > 5000 limit. ` +
            `Use a narrower grade selection or wait for Sprint E async path.`,
        );
      }
      return [...merged];
    }

    throw new BadRequestException(`Unknown bulk-generate selectionMode: ${(dto as any).selectionMode}`);
  }

  /**
   * Bulk generate invoices for a list of student accounts.
   * Uses Promise.allSettled with batched concurrency for throughput.
   * Skips students with existing active invoices for the same fee structures + billing period.
   *
   * Sprint C.4 — accepts the Sprint C.1 discriminated union (legacy flat,
   * tagged `students`, tagged `grades`). For `grades`, resolves to
   * studentIds[] via the academics API first. Sync threshold = 25
   * students; above that, the controller returns 413 directing the
   * operator to the async path (Sprint E).
   */
  /**
   * #477 — fill `memo` with every grade the school roster can supply, in one
   * call, before a bulk run starts resolving students one at a time.
   *
   * The roster read is capped (see `getStudentGradesBySchool`), so this seeds
   * what it can and leaves the rest absent; `resolveStudentGrade` then falls
   * back to a per-student lookup for whatever is missing. That keeps a
   * typical run at one round trip while staying correct on a roster larger
   * than the cap.
   */
  async seedStudentGradeMemo(
    schoolId: string,
    studentIds: string[],
    context: RequestContext,
    memo: StudentGradeMemo,
  ): Promise<void> {
    if (studentIds.length === 0) return;
    const wanted = new Set(studentIds);
    let roster: Map<string, string>;
    try {
      roster = await this.identityClient.getStudentGradesBySchool(schoolId, context);
    } catch (err) {
      this.logger.warn(
        `seedStudentGradeMemo: roster read failed schoolId=${schoolId}; resolving grades per student. ` +
          `${(err as Error).message}`,
      );
      return;
    }
    for (const [studentId, grade] of roster) {
      if (wanted.has(studentId) && !memo.has(studentId)) memo.set(studentId, grade);
    }
  }

  /**
   * #477 — resolve a student's grade level through the per-run memo.
   *
   * Best-effort by design. Identity being unreachable must not fail a whole
   * bulk run, so a failure resolves to `null`, which
   * `resolveApplicableFeeIds` treats as "cannot evaluate" and bills the full
   * requested set — the pre-#477 behaviour, and the safe direction: it
   * under-filters rather than silently dropping fees an operator asked for.
   */
  private async resolveStudentGrade(
    studentId: string,
    schoolId: string,
    context: RequestContext,
    memo: StudentGradeMemo,
  ): Promise<string | null> {
    const cached = memo.get(studentId);
    if (cached !== undefined) return cached;

    let grade: string | null = null;
    try {
      const info = await this.identityClient.getStudentInfo(studentId, {
        ...context,
        schoolId,
      } as RequestContext);
      grade = info?.gradeLevel ?? null;
    } catch (err) {
      this.logger.warn(
        `resolveStudentGrade: identity lookup failed for studentId=${studentId} ` +
          `schoolId=${schoolId}; billing the full requested fee set. ${(err as Error).message}`,
      );
    }
    memo.set(studentId, grade);
    return grade;
  }

  /**
   * #477 — narrow `feeStructures` to the subset billable to `studentId`,
   * returning their ids: the fees the student's grade and enrollment type
   * allow (`partitionFeesForStudent`).
   *
   * Returns `null` when nothing applies: that student has nothing to bill and
   * both bulk paths skip them rather than writing a zero-line invoice. The
   * count of such students is what `bulkPreview` reports as
   * `noApplicableFeesCount`. An unknown grade or enrollment type excludes
   * nothing on that ground.
   *
   * Takes already-fetched entities: every caller resolves the fee set once
   * per run, so re-reading it per student would add a DDB batch-get to the
   * hottest loop in bulk generation. `enrollmentMemo` comes from
   * `seedEnrollmentTypeMemo`; without it, enrollment type is unknown.
   */
  async resolveApplicableFeeIds(
    schoolId: string,
    studentId: string,
    feeStructures: FeeStructureEntity[],
    context: RequestContext,
    memo: StudentGradeMemo,
    enrollmentMemo?: EnrollmentTypeMemo,
    assignmentMemo?: FeeAssignmentMemo,
  ): Promise<string[] | null> {
    const grade = await this.resolveStudentGrade(studentId, schoolId, context, memo);
    const { applicable } = partitionFeesForStudent(feeStructures, {
      gradeLevel: grade,
      enrollmentType: enrollmentMemo?.get(studentId) ?? null,
      assignedFeeIds: assignmentMemo?.get(studentId) ?? NO_ASSIGNED_FEES,
    });
    if (applicable.length === 0) return null;
    return applicable.map(fs => fs.feeStructureId);
  }

  /**
   * #1589 — every student assigned to the run's opt-in fees on `billingDate`
   * (default: the school's today), one prefix read per opt-in fee. Empty
   * when no requested fee is opt-in.
   */
  async seedFeeAssignmentMemo(
    schoolId: string,
    feeStructures: FeeStructureEntity[],
    context: RequestContext,
    billingDate?: string,
    stayPeriod?: DayRange,
  ): Promise<FeeAssignmentMemo> {
    const optInFees = feeStructures.filter(isOptInFee);
    if (optInFees.length === 0 || !this.feeAssignmentResolver) return new Map();
    const memo = await this.feeAssignmentResolver.seedForFees(
      schoolId, optInFees, billingDate ?? await this.schoolToday(context), context,
    );
    const stayFees = stayPeriod ? optInFees.filter(isStayProRatedFee) : [];
    if (!stayPeriod || stayFees.length === 0) return memo;
    const windows = await this.feeAssignmentResolver.stayWindowsForFees(schoolId, stayFees, context);
    const settled = new Map<string, ReadonlySet<string>>(memo);
    for (const [studentId, chains] of windows) {
      settled.set(studentId, applyStays(settled.get(studentId), settleStays(stayFees, chains, stayPeriod)));
    }
    return settled;
  }

  /**
   * #1947 — the billing period's days, when hostel stays are settled by the
   * days they cover: the finHostelProration switch is on, a hostel fee billed
   * monthly, quarterly or per term is requested, and the bill's period names
   * days of the year. Undefined otherwise: the fee bills by date, as before.
   * A failed read of the years or terms is a 503, never a full bill.
   */
  async stayPeriodFor(
    schoolId: string,
    dto: { academicYear?: string; billingPeriod?: string },
    fees: ReadonlyArray<FeeStructureEntity>,
    context: RequestContext,
  ): Promise<DayRange | undefined> {
    const stayFees = fees.filter(isStayProRatedFee);
    if (stayFees.length === 0 || !dto.billingPeriod?.trim() || !dto.academicYear || !this.feeAssignmentResolver) return undefined;
    if (!(await financeFlagOn('finHostelProration', context.tenantId))) return undefined;
    const years = await this.identityClient.getAcademicYears(schoolId, context);
    if (!years) throw proRateLookupUnavailable('the school\'s academic years');
    const wanted = dto.academicYear.trim().toLowerCase();
    const year = years.find(y => y.yearId === dto.academicYear || y.name.trim().toLowerCase() === wanted);
    if (!year?.startDate || !year.endDate) {
      this.logger.warn({ action: 'invoice.hostel_stay_period_skipped', schoolId, reason: year ? 'year_dates_missing' : 'academic_year_unknown' });
      return undefined;
    }
    const terms = stayFees.some(f => f.frequency === 'term') ? await this.identityClient.getTermsForYear(schoolId, year.yearId, context) : undefined;
    if (stayFees.some(f => f.frequency === 'term') && !terms) throw proRateLookupUnavailable('the school\'s terms');
    const range = periodRangeOf(dto.billingPeriod, { startDate: year.startDate, endDate: year.endDate, ...(terms && { terms }) });
    if (!range) {
      this.logger.warn({ action: 'invoice.hostel_stay_period_skipped', schoolId, reason: 'period_not_mapped' });
      return undefined;
    }
    const [start, end] = range.split('..');
    return { start, end };
  }

  /** #1947 — the pro-rate discounts of one student's hostel stays for the bill's period. */
  private async hostelStayDiscounts(
    schoolId: string,
    dto: { studentId: string; academicYear?: string; billingPeriod?: string },
    fees: ReadonlyArray<FeeStructureEntity>,
    context: RequestContext,
  ): Promise<{ discounts: ProRateDiscount[]; touched: ReadonlySet<string> }> {
    const period = await this.stayPeriodFor(schoolId, dto, fees, context);
    if (!period || !this.feeAssignmentResolver) return { discounts: [], touched: new Set() };
    const stayFees = fees.filter(isStayProRatedFee);
    const windows = await this.feeAssignmentResolver.stayWindowsForStudent(schoolId, dto.studentId, stayFees, context);
    const settled = settleStays(stayFees, windows, period);
    return { discounts: settled.discounts, touched: settled.touched };
  }

  /** The requested opt-in fees one student is assigned on `billingDate`, or whose stays touch `stayPeriod`; none without the resolver. */
  private async assignedOptInFeeIds(
    schoolId: string,
    studentId: string,
    optInFees: FeeStructureEntity[],
    billingDate: string,
    context: RequestContext,
    stayPeriod?: DayRange,
  ): Promise<ReadonlySet<string>> {
    if (!this.feeAssignmentResolver) return NO_ASSIGNED_FEES;
    const assigned = await this.feeAssignmentResolver.assignedFeeIdsForStudent(schoolId, studentId, optInFees, billingDate, context);
    const stayFees = stayPeriod ? optInFees.filter(isStayProRatedFee) : [];
    if (!stayPeriod || stayFees.length === 0) return assigned;
    const windows = await this.feeAssignmentResolver.stayWindowsForStudent(schoolId, studentId, stayFees, context);
    return applyStays(assigned, settleStays(stayFees, windows, stayPeriod));
  }

  /**
   * Fill `memo` with each student's enrollment type for the run's academic
   * year, in one paged academics read, when a requested fee is limited by
   * enrollment type. Leaves it empty otherwise (no read needed). A student
   * with no enrollment that year is stored as unknown (null).
   *
   * Throws 503 ENROLLMENT_TYPES_UNAVAILABLE when the read fails: a run that
   * could not tell new admissions from returning students would bill a new
   * admission fee to everyone.
   */
  async seedEnrollmentTypeMemo(
    schoolId: string,
    feeStructures: FeeStructureEntity[],
    academicYearLabel: string | undefined,
    studentIds: string[],
    context: RequestContext,
    memo: EnrollmentTypeMemo,
  ): Promise<void> {
    if (studentIds.length === 0 || !feeStructures.some(feeRestrictsEnrollmentType)) return;
    const yearId = await this.resolveEnrollmentYearId(schoolId, feeStructures, academicYearLabel, context);
    if (!yearId) return;
    const types = await this.identityClient.getEnrollmentTypesForYear(schoolId, yearId, context);
    for (const studentId of studentIds) {
      memo.set(studentId, toFeeEnrollmentType(types.get(studentId)));
    }
  }

  /**
   * Bulk Ops Sprint C.6 — preview the result of a bulk-generate call
   * WITHOUT writing anything. Wizard's Step 4 confirm screen consumes
   * this to render "Will generate N invoices, M skipped (duplicates),
   * estimated K seconds" before the operator commits.
   *
   * Resolves studentIds[] via the same C.3 helper as generateBulk, then
   * checks each for an existing active invoice with the same fee
   * structures + billing period. Returns counts, plus `duplicates` naming
   * each already-billed student and the invoice that bills them. No DDB
   * writes.
   *
   * `estimatedDurationSec` is a rough projection: assumes ~300ms per
   * student (single-PDF render rate of the existing generate path under
   * the batched-Promise.allSettled(10) concurrency). Operators care more
   * about the order of magnitude than the precision.
   */
  async bulkPreview(
    schoolId: string,
    dto: {
      selectionMode?: 'students' | 'grades';
      studentIds?: string[];
      gradeLevels?: string[];
      feeStructureIds: string[];
      billingPeriod?: string;
      /** Needed for `detail: 'lines'`: the one-time guard and sibling-rule year scoping read it. */
      academicYear?: string;
      customLineItems?: CustomLineItem[];
      skipZeroTotal?: boolean;
      /** `'lines'` prices every student through the generation planner. */
      detail?: 'lines';
      feeAmounts?: Array<{ feeStructureId: string; amount: number }>;
    },
    context: RequestContext,
  ): Promise<{
    studentCount: number;
    /**
     * #554 — Plain preview: students not resolved as duplicate, agreement_blocked,
     * or no_applicable_fees. Under `detail=lines`: also excludes `unavailable`
     * students (could not be resolved or priced); `zero_total` stays eligible.
     */
    eligibleCount: number;
    duplicateCount: number;
    estimatedDurationSec: number;
    studentsWithBalance?: number;
    studentsNotBilledThisPeriod?: number;
    studentsNewAdmission?: number;
    /** #465 — students whose agreement already priced this term; generation skips them. */
    agreementBlockedCount?: number;
    /** #477 — students no requested fee structure applies to; generation skips them. */
    noApplicableFeesCount?: number;
    /** #554 — `detail: 'lines'` only: students with status `unavailable`. */
    unpriceableCount?: number;
    /** Each student counted in `duplicateCount`, with the invoice that already bills them. */
    duplicates?: BulkPreviewDuplicate[];
    students?: Array<PreviewBillingSource | BulkPreviewStudentDetail>;
    /** `detail: 'lines'` only. */
    totals?: BulkPreviewTotals & { unpriceableCount?: number };
  }> {
    const detail = dto.detail === 'lines';
    const chargeOnly = !!dto.customLineItems?.length && !!dto.billingPeriod;
    if (detail && (!dto.academicYear || (dto.feeStructureIds.length === 0 && !chargeOnly))) {
      throw new BadRequestException(
        'detail=lines needs academicYear and at least one feeStructureId (or customLineItems with a ' +
          'billingPeriod): the preview prices each student exactly as generation would.',
      );
    }
    assertNoReceivableLines(dto.customLineItems);

    const studentIds = await this.resolveStudentIdsForBulkGenerate(schoolId, dto, context);
    if (detail && studentIds.length > BULK_PREVIEW_DETAIL_LIMIT) {
      throw new PayloadTooLargeException({
        code: 'BULK_PREVIEW_DETAIL_LIMIT_EXCEEDED',
        message:
          `The selection resolved to ${studentIds.length} students; detail=lines prices at most ` +
          `${BULK_PREVIEW_DETAIL_LIMIT} per request. Preview one grade at a time.`,
        resolvedStudentCount: studentIds.length,
        limit: BULK_PREVIEW_DETAIL_LIMIT,
      });
    }

    // Each student resolved the way a bulk run resolves them: the fees their
    // grade and enrollment type allow, then the duplicate check on those fees.
    // Per-student failures are best-effort: the student is left unresolved
    // (counted eligible, as before) rather than failing the preview.
    const loadedFees = dto.feeStructureIds.length > 0
      ? await this.feeStructuresService.getByIds(schoolId, dto.feeStructureIds, context)
      : [];
    await this.assertBillable(schoolId, loadedFees, dto.academicYear, context);
    assertPeriodForPeriodicFees(loadedFees, dto.billingPeriod);
    await this.assertMonthsBilled(schoolId, loadedFees, dto.billingPeriod, context);
    const feeStructures = await this.atTypedAmounts(loadedFees, dto, context);
    const gradeMemo = createStudentGradeMemo();
    const enrollmentMemo = createEnrollmentTypeMemo();
    let assignmentMemo: FeeAssignmentMemo = new Map();
    const resolutions: Array<BulkStudentResolution | undefined> = new Array(studentIds.length);
    const families: FeeFamilies = feeStructures.length > 0
      ? await this.feeStructuresService.getFeeFamilies(schoolId, feeStructures, context)
      : new Map();
    if (feeStructures.length > 0 || chargeOnly) {
      await this.seedStudentGradeMemo(schoolId, studentIds, context, gradeMemo);
      await this.seedEnrollmentTypeMemo(schoolId, feeStructures, dto.academicYear, studentIds, context, enrollmentMemo);
      assignmentMemo = await this.seedFeeAssignmentMemo(
        schoolId, feeStructures, context, undefined, await this.stayPeriodFor(schoolId, dto, feeStructures, context),
      );
      await withConcurrencyLimit(studentIds, PREVIEW_CONCURRENCY, async (studentId, i) => {
        try {
          resolutions[i] = await this.resolveBulkStudent(
            schoolId, studentId, feeStructures, families, dto, context, gradeMemo, enrollmentMemo, assignmentMemo,
          );
        } catch (err) {
          this.logger.warn(
            `bulkPreview: could not resolve studentId=${studentId} schoolId=${schoolId}: ${(err as Error).message}`,
          );
        }
      });
    }

    // `duplicateCount` is the length of this list, so the two cannot disagree.
    const duplicates: BulkPreviewDuplicate[] = [];
    const noApplicableFeeIds = new Set<string>();
    const applicableByStudent = new Map<string, string[]>();
    resolutions.forEach((r, i) => {
      const studentId = studentIds[i];
      if (r?.status === 'duplicate') {
        duplicates.push({ studentId, invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber, status: r.invoiceStatus });
      } else if (r?.status === 'no_applicable_fees') {
        noApplicableFeeIds.add(studentId);
      } else if (r?.status === 'billable') {
        applicableByStudent.set(studentId, r.applicableFeeIds);
      }
    });
    const duplicateCount = duplicates.length;
    const duplicateStudentIds = new Set(duplicates.map(d => d.studentId));

    // Sprint C Phase 1 — three derivable-segment counters powering the
    // wizard Step 1 rail's "balance due / new admission / not billed this
    // period" rows. All best-effort: any underlying query failure yields
    // `undefined` for that counter (frontend renders as "—") rather than
    // failing the whole preview. Background: smart-segment chips (transport
    // users / boarders / scholarship) need new student demographic fields
    // that don't exist yet — those wait for Phase 2. These three counters
    // are derivable today from finance state alone.
    const segCounters = await this.computePreviewSegmentCounters(
      schoolId,
      studentIds,
      dto.billingPeriod,
      context,
    );

    // EPIC-FB FB-3.7 — per-student billingSource projection of the settled-
    // semantics partition, on today's date (the bulk paths have no
    // issuedDate input): 'agreement' = every requested feeType covered by
    // the student's active agreement; 'mixed' = some; 'standard' = none /
    // no agreement. Additive + best-effort: flag-off or any resolution
    // failure omits the field entirely (pre-FB response shape).
    const students = await this.computePreviewBillingSources(
      schoolId,
      studentIds,
      feeStructures,
      applicableByStudent,
      context,
    );

    // #465 — a student whose agreement already priced this term is NOT
    // eligible: generation skips them as agreement_blocked. Counted
    // separately from catalog duplicates (they are different reasons) and
    // unioned for eligibility so a student who is both is not counted twice.
    const agreementBlockedIds = new Set(
      (students ?? []).filter((st) => st.agreementBlocked).map((st) => st.studentId),
    );

    const detailed = detail
      ? await this.computePreviewDetail(
          schoolId, studentIds, feeStructures, families, resolutions, students, dto, context, gradeMemo, enrollmentMemo,
          assignmentMemo,
        )
      : undefined;

    // #554 — under detail=lines, students whose preview failed (`unavailable`)
    // are excluded from eligibleCount and surfaced separately as unpriceableCount.
    // `zero_total` stays eligible, matching plain preview.
    const unpriceableIds = new Set(
      (detailed?.rows ?? []).filter((r) => r.status === 'unavailable').map((r) => r.studentId),
    );
    const ineligible = new Set([
      ...duplicateStudentIds,
      ...agreementBlockedIds,
      ...noApplicableFeeIds,
      ...unpriceableIds,
    ]);
    const eligibleCount = studentIds.length - ineligible.size;

    // ~300ms/student average per generate path; rough enough for an
    // operator confirmation banner ("≈ 30 sec for 100 students").
    const estimatedDurationSec = Math.max(1, Math.ceil(Math.max(eligibleCount, 0) * 0.3));

    this.logger.log(
      `bulkPreview schoolId=${schoolId} resolved=${studentIds.length} duplicates=${duplicateCount} ` +
      `agreementBlocked=${agreementBlockedIds.size} noApplicableFees=${noApplicableFeeIds.size} ` +
      `unpriceable=${unpriceableIds.size} eligible=${eligibleCount} detail=${detail ? 'lines' : 'none'}`,
    );

    return {
      studentCount: studentIds.length,
      eligibleCount,
      duplicateCount,
      estimatedDurationSec,
      ...segCounters,
      ...(detailed
        ? {
            students: detailed.rows,
            agreementBlockedCount: agreementBlockedIds.size,
            unpriceableCount: unpriceableIds.size,
            totals: detailed.totals,
          }
        : students
          ? { students, agreementBlockedCount: agreementBlockedIds.size }
          : {}),
      noApplicableFeesCount: noApplicableFeeIds.size,
      duplicates,
    };
  }

  /**
   * `bulkPreview?detail=lines` — each student priced by `planInvoice` in
   * preview mode with the inputs a bulk run gives `generate()`, so the row is
   * the invoice the run would write and `totals.total` is what it would bill.
   * Rule lists and agreement resolutions are memoized for the whole request.
   */
  private async computePreviewDetail(
    schoolId: string,
    studentIds: string[],
    feeStructures: FeeStructureEntity[],
    families: FeeFamilies,
    resolutions: Array<BulkStudentResolution | undefined>,
    sources: PreviewBillingSource[] | undefined,
    dto: {
      feeStructureIds: string[];
      billingPeriod?: string;
      academicYear?: string;
      customLineItems?: CustomLineItem[];
      skipZeroTotal?: boolean;
      feeAmounts?: Array<{ feeStructureId: string; amount: number }>;
    },
    context: RequestContext,
    gradeMemo: StudentGradeMemo,
    enrollmentMemo: EnrollmentTypeMemo,
    assignmentMemo: FeeAssignmentMemo,
  ): Promise<{ rows: BulkPreviewStudentDetail[]; totals: BulkPreviewTotals }> {
    // Same batch-level test as generation's skipZeroTotal pre-filter.
    const zeroTotalBatch = dto.skipZeroTotal === true && await this.isZeroTotalBatch(schoolId, feeStructures, dto, context);

    const agreementMemo: AgreementResolutionMemo = new Map();
    const siblingMemo = createSiblingDiscountMemo();
    const dueDate = await this.schoolToday(context);
    const rows: BulkPreviewStudentDetail[] = new Array(studentIds.length);
    // The roster `seedStudentGradeMemo` already read (cached), so naming the
    // rows costs no extra call. A student it lacks has no name on the row.
    const directory = await this.identityClient.getStudentDirectoryBySchool(schoolId, context);

    await withConcurrencyLimit(studentIds, PREVIEW_CONCURRENCY, async (studentId, i) => {
      const student = directory.get(studentId);
      const base: BulkPreviewStudentDetail = {
        ...(sources?.[i] ?? { studentId, billingSource: 'standard' as const }),
        ...(student?.fullName ? { studentName: student.fullName } : {}),
        ...(student?.studentNumber ? { studentNumber: student.studentNumber } : {}),
        gradeLevel: gradeMemo.get(studentId) ?? null,
        ...(enrollmentMemo.has(studentId) ? { enrollmentType: enrollmentMemo.get(studentId) ?? null } : {}),
      };
      const skipped = (row: Partial<BulkPreviewStudentDetail>): BulkPreviewStudentDetail => ({
        ...base,
        lines: [],
        total: 0,
        ...row,
      });

      if (zeroTotalBatch) {
        rows[i] = skipped({ status: 'zero_total' });
        return;
      }
      const resolution = resolutions[i];
      if (!resolution) {
        rows[i] = skipped({ status: 'unavailable', error: 'Could not check this student\'s grade, enrollment or existing invoices.' });
        return;
      }
      if (resolution.status === 'no_applicable_fees') {
        rows[i] = skipped({ status: 'no_applicable_fees' });
        return;
      }
      if (resolution.status === 'duplicate') {
        rows[i] = skipped({
          status: 'duplicate',
          duplicateInvoice: {
            invoiceId: resolution.invoiceId,
            invoiceNumber: resolution.invoiceNumber,
            status: resolution.invoiceStatus,
          },
        });
        return;
      }

      try {
        // Generation refuses a student academics places at another school
        // (F-19), and a run skips them, so the preview leaves them out of the
        // totals too. The roster already read proves the rest.
        if (!directory.has(studentId)) {
          let info: Awaited<ReturnType<IdentityClientService['getStudentInfo']>>;
          try {
            info = await this.identityClient.getStudentInfo(studentId, { ...context, schoolId }, { strict: true });
          } catch {
            rows[i] = skipped({ status: 'unavailable', error: 'Could not look this student up; try again.' });
            return;
          }
          if (!isStudentAtSchool(info, schoolId)) {
            rows[i] = skipped({ status: 'unavailable', error: 'This student is not a student of this school; a bulk run skips them.' });
            return;
          }
        }
        const plan = await this.planInvoice(
          schoolId,
          {
            studentId,
            academicYear: dto.academicYear!,
            billingPeriod: dto.billingPeriod,
            feeStructureIds: resolution.applicableFeeIds,
            feeAmounts: amountsFor(dto.feeAmounts, resolution.applicableFeeIds),
            dueDate,
            customLineItems: dto.customLineItems,
            gradeLevel: gradeMemo.get(studentId) ?? undefined,
          },
          context,
          'preview',
          agreementMemo,
          siblingMemo,
          {
            enrollmentType: enrollmentMemo.get(studentId) ?? null,
            feeStructures,
            families,
            duplicatesChecked: true,
            assignedFeeIds: assignmentMemo.get(studentId) ?? NO_ASSIGNED_FEES,
          },
        );
        const [blocker] = plan.blockers;
        // Shaped like the one-student preview's, so a row can name the invoice
        // that already priced a fee (FIN-AG.5 notice, FIN-AG.8 blocker).
        if (plan.blockers.length > 0) base.blockers = plan.blockers;
        if (plan.notices.length > 0) base.notices = plan.notices;
        if (!blocker) {
          rows[i] = { ...base, status: 'billable', lines: toPreviewLines(plan), total: round2(plan.built.grandTotal) };
        } else if (blocker.code === 'AGREEMENT_ACTIVE') {
          rows[i] = skipped({ status: 'agreement_blocked', agreementBlocked: true });
        } else if (blocker.code === 'NOT_APPLICABLE' || blocker.code === 'FEE_NOT_ASSIGNED') {
          rows[i] = skipped({ status: 'no_applicable_fees' });
        } else {
          rows[i] = skipped({
            status: 'duplicate',
            ...(blocker.invoiceId && blocker.invoiceNumber
              ? { duplicateInvoice: { invoiceId: blocker.invoiceId, invoiceNumber: blocker.invoiceNumber } }
              : {}),
          });
        }
      } catch (err) {
        this.logger.warn(
          `bulkPreview: could not price studentId=${studentId} schoolId=${schoolId}: ${(err as Error).message}`,
        );
        rows[i] = skipped({ status: 'unavailable', error: (err as Error).message });
      }
    });

    const billable = rows.filter(r => r.status === 'billable');
    return {
      rows,
      totals: {
        invoices: billable.length,
        students: studentIds.length,
        total: round2(billable.reduce((sum, r) => sum + (r.total ?? 0), 0)),
      },
    };
  }

  /**
   * Each student's agreement projection over the fees generation would bill
   * them: their applicable fees when they were resolved as billable, else the
   * requested set. Requested structures are named so the preview can say
   * exactly which ones an agreement replaces (#465).
   */
  private async computePreviewBillingSources(
    schoolId: string,
    studentIds: string[],
    requestedFees: FeeStructureEntity[],
    applicableByStudent: Map<string, string[]>,
    context: RequestContext,
  ): Promise<PreviewBillingSource[] | undefined> {
    if (!(await financeSwitchOn('finAgreements', context.tenantId))) return undefined;
    if (!this.agreementResolver) return undefined;

    try {
      const memo: AgreementResolutionMemo = new Map();
      const today = await this.schoolToday(context);
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      return await Promise.all(
        studentIds.map(async (studentId) => {
          const applicableIds = applicableByStudent.get(studentId);
          const requested = applicableIds
            ? requestedFees.filter((fs) => applicableIds.includes(fs.feeStructureId))
            : requestedFees;
          const requestedFeeTypes = [
            ...new Set(
              requested
                .map((fs) => fs.feeType as string | undefined)
                .filter((t): t is string => typeof t === 'string' && t.length > 0),
            ),
          ];
          const resolved = await this.agreementResolver!.getActiveAgreementForStudent(
            studentId,
            schoolId,
            today,
            context,
            memo,
          );
          if (!resolved || requestedFeeTypes.length === 0) {
            return { studentId, billingSource: 'standard' as const };
          }

          const { agreement, allocationForStudent } = resolved;
          const coveredSet = new Set<string>(agreement.coveredFeeTypes as string[]);
          const covered = requested.filter((fs) => !fs.amountVaries && fs.feeType !== undefined && coveredSet.has(fs.feeType as string));
          if (covered.length === 0) {
            return { studentId, billingSource: 'standard' as const };
          }

          // FIN-AG.5 — covered fees the chain already priced this term are
          // dropped from the invoice; the student is blocked only when
          // nothing else is left to bill.
          let priced: ReturnType<typeof agreementPricedFees> | undefined;
          try {
            const chainId = agreement.versionParentId || agreement.agreementId;
            const invoices = await this.queryStudentInvoicesExhaustive(
              client, studentId, undefined, undefined, undefined, false, context,
            );
            priced = agreementPricedFees(invoices as any, agreement.agreementId, chainId, agreement.terms.agreementType);
          } catch {
            // Best-effort, like the rest of the preview: an unknown answer
            // leaves the student eligible rather than failing the preview.
          }
          const isPriced = (fs: FeeStructureEntity) =>
            !!priced && (priced.all || priced.feeTypes.has(fs.feeType as string) || priced.feeStructureIds.has(fs.feeStructureId));
          const unpriced = covered.filter((fs) => !isPriced(fs));
          const agreementBlocked = unpriced.length === 0 && covered.length === requested.length;
          if (unpriced.length === 0 && !agreementBlocked) {
            return { studentId, billingSource: 'standard' as const, suppressedFeeStructureIds: covered.map((fs) => fs.feeStructureId), agreementAmount: 0 };
          }
          const coveredFeeTypes = [...new Set((agreementBlocked ? covered : unpriced).map((fs) => fs.feeType as string))];
          const billingSource =
            covered.length === requested.length ? 'agreement' as const : 'mixed' as const;
          const suppressedFeeStructureIds = covered.map((fs) => fs.feeStructureId);
          const agreementAmount = agreementBlocked
            ? 0
            : agreementReplacementLines(agreement as any, allocationForStudent, studentId, coveredFeeTypes)
              .reduce((sum, line) => sum + line.amount, 0);

          return {
            studentId,
            billingSource,
            coveredFeeTypes,
            suppressedFeeStructureIds,
            agreementAmount: Math.round(agreementAmount * 100) / 100,
            agreementBlocked,
          };
        }),
      );
    } catch (e: any) {
      this.logger.warn(
        `bulkPreview: billingSource resolution failed (school=${schoolId}): ${e?.message ?? e}`,
      );
      return undefined;
    }
  }

  /**
   * Sprint C Phase 1 — derivable segment counters for the wizard rail.
   *
   * Three counts surfaced inline next to the recipient list:
   *   - studentsWithBalance         — billing-account `balance > 0`
   *   - studentsNotBilledThisPeriod — none of student's invoices match billingPeriod
   *   - studentsNewAdmission        — student has zero invoices ever
   *
   * Implementation: 2 DDB-side queries shared across the 3 counters —
   * one student-accounts list (for balance) and one listForStudents (for
   * invoice history, which then buckets into "this period" + "ever"). Each
   * counter is independently best-effort — a failure in one branch logs a
   * warning and returns undefined for THAT counter only, never throws.
   *
   * Cost: bounded by `studentIds.length` (resolved set already capped at
   * 5000 by C.3); typical batch is < 500. The student-accounts list scans
   * up to 500 rows; listForStudents does N GSI2 queries internally — same
   * profile the bulk-generate worker uses for duplicate detection.
   */
  private async computePreviewSegmentCounters(
    schoolId: string,
    studentIds: string[],
    billingPeriod: string | undefined,
    context: RequestContext,
  ): Promise<{
    studentsWithBalance?: number;
    studentsNotBilledThisPeriod?: number;
    studentsNewAdmission?: number;
  }> {
    if (studentIds.length === 0) {
      return {
        studentsWithBalance: 0,
        studentsNotBilledThisPeriod: 0,
        studentsNewAdmission: 0,
      };
    }
    const studentIdSet = new Set(studentIds);
    const out: {
      studentsWithBalance?: number;
      studentsNotBilledThisPeriod?: number;
      studentsNewAdmission?: number;
    } = {};

    // 1. studentsWithBalance — list billing accounts with `balance > 0` and
    //    intersect with the resolved set. Uses the existing
    //    StudentAccountsService.list with the hasOutstandingBalance filter,
    //    which queries GSI1 by school scope.
    try {
      const accts = await this.studentAccountsService.list(schoolId, context, {
        hasOutstandingBalance: true,
        limit: Math.max(500, studentIds.length),
      });
      let n = 0;
      for (const a of accts.items) {
        if (studentIdSet.has(a.studentId)) n++;
      }
      out.studentsWithBalance = n;
    } catch (e: any) {
      this.logger.warn(
        `bulkPreview: studentsWithBalance failed (school=${schoolId}): ${e?.message ?? e}`,
      );
    }

    // 2 & 3 — share a single listForStudents call (no period filter); bucket
    //         client-side into "billed this period" + "billed ever" sets.
    try {
      const invQueryLimit = Math.max(100, studentIds.length * 2);
      const inv = await this.listForStudents(schoolId, studentIds, context, {
        limit: invQueryLimit,
      });
      const everBilled = new Set<string>();
      const billedInPeriod = new Set<string>();
      for (const i of inv.items) {
        if (i.studentId) {
          everBilled.add(i.studentId);
          if (billingPeriod && billingPeriodKeyOf(i) === normaliseBillingPeriod(billingPeriod)) {
            billedInPeriod.add(i.studentId);
          }
        }
      }
      out.studentsNewAdmission = studentIds.filter(id => !everBilled.has(id)).length;
      // Only meaningful when a billingPeriod was supplied — otherwise the
      // "not billed in [period]" question has no anchor; leave undefined.
      if (billingPeriod) {
        out.studentsNotBilledThisPeriod = studentIds.filter(
          id => !billedInPeriod.has(id),
        ).length;
      }
    } catch (e: any) {
      this.logger.warn(
        `bulkPreview: studentsNotBilledThisPeriod+studentsNewAdmission failed ` +
          `(school=${schoolId}): ${e?.message ?? e}`,
      );
    }

    return out;
  }

  /**
   * Controller-facing guard for the bulk path. Called before student
   * resolution so the operator is refused once, rather than after 607
   * identity lookups — the ad-hoc lines are the same for every student, so a
   * per-student failure would be the same error 607 times.
   */
  assertAdHocLinesBillable(items: ReadonlyArray<{ name: string }> | undefined): void {
    assertNoReceivableLines(items);
  }

  /**
   * What a bulk run does with one student before pricing them, in the order
   * every bulk path applies it: skip them when no requested fee applies to
   * their grade and enrollment type, skip them when an invoice already bills
   * their applicable fees (`findBulkDuplicate`), otherwise bill the
   * applicable fees. Shared by the sync run, the worker and `bulkPreview`.
   */
  async resolveBulkStudent(
    schoolId: string,
    studentId: string,
    feeStructures: FeeStructureEntity[],
    families: FeeFamilies,
    dto: {
      billingPeriod?: string;
      academicYear?: string;
      customLineItems?: ReadonlyArray<{ name: string; feeType: AdHocFeeType }>;
    },
    context: RequestContext,
    gradeMemo: StudentGradeMemo,
    enrollmentMemo?: EnrollmentTypeMemo,
    assignmentMemo?: FeeAssignmentMemo,
  ): Promise<BulkStudentResolution> {
    // #477 — bill each student only the fees their grade and enrollment type
    // allow. The operator selects fees for a cohort, not for one named
    // student, so a fee that does not apply is dropped rather than failing
    // the student. Nothing applicable at all means nothing to bill.
    // A charge-only run has no fee to apply, so it bills everyone selected.
    const applicableFeeIds = feeStructures.length === 0 && dto.customLineItems?.length
      ? []
      : await this.resolveApplicableFeeIds(
          schoolId, studentId, feeStructures, context, gradeMemo, enrollmentMemo, assignmentMemo,
        );
    if (applicableFeeIds === null) return { status: 'no_applicable_fees' };

    const applicableFees = feeStructures.filter(fs => applicableFeeIds.includes(fs.feeStructureId));
    const duplicate = await this.findBulkDuplicate(
      schoolId,
      studentId,
      applicableFees,
      {
        ...dto,
        academicYearId: applicableFees.some(billedOnce)
          ? await this.academicYearIdOf(schoolId, dto.academicYear, context)
          : undefined,
      },
      context,
      families,
      dto.billingPeriod ? await this.periodRangeResolver(schoolId, dto.academicYear, applicableFees, context) : undefined,
    );
    if (duplicate) {
      return {
        status: 'duplicate',
        invoiceId: duplicate.invoiceId,
        invoiceNumber: duplicate.invoiceNumber,
        invoiceStatus: duplicate.status,
      };
    }

    return { status: 'billable', applicableFeeIds };
  }

  async generateBulk(
    schoolId: string,
    dto: {
      selectionMode?: 'students' | 'grades';
      studentIds?: string[];
      gradeLevels?: string[];
      feeStructureIds: string[];
      academicYear: string;
      billingPeriod?: string;
      dueDate?: string;
      notes?: string;
      customLineItems?: Array<{ name: string; amount: number; feeType: AdHocFeeType }>;
      skipZeroTotal?: boolean;
      includeBalanceBroughtForward?: boolean;
      feeAmounts?: Array<{ feeStructureId: string; amount: number }>;
    },
    context: RequestContext,
  ): Promise<BulkGenerateSyncResult> {
    const BATCH_SIZE = 10;
    const SYNC_LIMIT = 25;
    const errors: BulkGenerateError[] = [];
    const invoiceIds: string[] = [];
    const skippedStudents: BulkSkippedStudent[] = [];

    // Sprint C.3 — resolve target studentIds[] BEFORE fee-structure load
    // so a grade-resolution failure short-circuits early.
    const studentIds = await this.resolveStudentIdsForBulkGenerate(schoolId, dto, context);

    if (studentIds.length > SYNC_LIMIT) {
      throw new PayloadTooLargeException({
        code: 'BULK_GENERATE_SYNC_LIMIT_EXCEEDED',
        message:
          `Resolved ${studentIds.length} students > sync limit (${SYNC_LIMIT}). ` +
          `Use the async endpoint with ?async=true (Sprint E) or narrow the selection.`,
        resolvedStudentCount: studentIds.length,
        syncLimit: SYNC_LIMIT,
      });
    }

    // Fetch fee structures once (shared across all students)
    const loadedFees = await this.feeStructuresService.getByIds(
      schoolId,
      dto.feeStructureIds,
      context,
    );
    if (loadedFees.length === 0 && dto.feeStructureIds.length > 0) {
      throw new BadRequestException('No valid fee structures found');
    }
    await this.assertBillable(schoolId, loadedFees, dto.academicYear, context);
    assertPeriodForPeriodicFees(loadedFees, dto.billingPeriod);
    await this.assertMonthsBilled(schoolId, loadedFees, dto.billingPeriod, context);
    const feeStructures = await this.atTypedAmounts(loadedFees, dto, context);

    // Sprint C Phase 1 — skipZeroTotal pre-filter: a batch whose projected
    // gross is 0 is skipped whole. Counted as skipped, no `generate()` call
    // made, no DDB write. See `isZeroTotalBatch`.
    if (dto.skipZeroTotal) {
      if (await this.isZeroTotalBatch(schoolId, feeStructures, dto, context)) {
        this.logger.log(
          `Bulk generation skipped all ${studentIds.length} students — ` +
            `projected total = 0 and skipZeroTotal:true.`,
        );
        return {
          generated: 0,
          skipped: studentIds.length,
          errors,
          resolvedStudentCount: studentIds.length,
          invoiceIds,
          skippedStudents: studentIds.map(studentId => ({ studentId, reason: 'zero_total' as const })),
        };
      }
    }

    // EPIC-FB FB-3.7 — one resolver memo per bulk run (resolver JSDoc
    // contract); repeat (student, date) resolutions are served from memory.
    const agreementMemo: AgreementResolutionMemo = new Map();
    // FB-5.2 — one sibling-discount memo per run: the rule list is fetched
    // once for the whole batch instead of once per student.
    const siblingMemo = createSiblingDiscountMemo();
    // #477 — grades for the whole selection in one roster read, so the
    // per-student applicability check below costs no extra round trips.
    const gradeMemo = createStudentGradeMemo();
    await this.seedStudentGradeMemo(schoolId, studentIds, context, gradeMemo);
    const enrollmentMemo = createEnrollmentTypeMemo();
    await this.seedEnrollmentTypeMemo(schoolId, feeStructures, dto.academicYear, studentIds, context, enrollmentMemo);
    const assignmentMemo = await this.seedFeeAssignmentMemo(
      schoolId, feeStructures, context, undefined, await this.stayPeriodFor(schoolId, dto, feeStructures, context),
    );
    const families = await this.feeStructuresService.getFeeFamilies(schoolId, feeStructures, context);

    // Process students in batches
    for (let i = 0; i < studentIds.length; i += BATCH_SIZE) {
      const batch = studentIds.slice(i, i + BATCH_SIZE);

      const results = await Promise.allSettled(
        batch.map(async (studentId: string): Promise<{ invoiceId: string } | { skip: BulkSkippedStudent }> => {
          const resolution = await this.resolveBulkStudent(
            schoolId, studentId, feeStructures, families, dto, context, gradeMemo, enrollmentMemo, assignmentMemo,
          );
          if (resolution.status === 'no_applicable_fees') {
            return { skip: { studentId, reason: 'no_applicable_fees' } };
          }
          if (resolution.status === 'duplicate') {
            return { skip: { studentId, reason: 'duplicate', invoiceId: resolution.invoiceId } };
          }
          const applicableFeeIds = resolution.applicableFeeIds;

          try {
            const invoice = await this.generate(
              schoolId,
              {
                studentId: studentId,
                feeStructureIds: applicableFeeIds,
                feeAmounts: amountsFor(dto.feeAmounts, applicableFeeIds),
                academicYear: dto.academicYear,
                academicYearId: (dto as { academicYearId?: string }).academicYearId,
                billingPeriod: dto.billingPeriod,
                dueDate: dto.dueDate,
                notes: dto.notes,
                customLineItems: dto.customLineItems,
                gradeLevel: gradeMemo.get(studentId) ?? undefined,
                includeBalanceBroughtForward: dto.includeBalanceBroughtForward,
              },
              context,
              agreementMemo,
              siblingMemo,
              {
                enrollmentType: enrollmentMemo.get(studentId) ?? null,
                families,
                assignedFeeIds: assignmentMemo.get(studentId) ?? NO_ASSIGNED_FEES,
              },
            );
            return { invoiceId: invoice.id };
          } catch (err) {
            const skip = agreementBlockedSkip(studentId, err)
              ?? studentNotInSchoolSkip(studentId, err)
              ?? proRateRefusalSkip(studentId, err)
              ?? periodClaimSkip(studentId, err);
            if (skip) return { skip };
            throw err;
          }
        }),
      );

      results.forEach((result, j) => {
        if (result.status === 'fulfilled') {
          if ('skip' in result.value) skippedStudents.push(result.value.skip);
          else invoiceIds.push(result.value.invoiceId);
        } else {
          errors.push({ studentId: batch[j], reason: result.reason?.message || 'Unknown error' });
        }
      });
    }

    this.logger.log(
      `Bulk generation complete: ${invoiceIds.length} generated, ${skippedStudents.length} skipped, ` +
        `${errors.length} errors (${studentIds.length} students resolved)`,
    );
    return {
      generated: invoiceIds.length,
      skipped: skippedStudents.length,
      errors,
      resolvedStudentCount: studentIds.length,
      invoiceIds,
      skippedStudents,
    };
  }

  /**
   * Sprint E.4 — per-student generate path used by `BulkInvoiceGenerateWorker`.
   *
   * Differences from `generate()`:
   *   - Caller pre-allocates the invoice number via
   *     `SequenceService.incrementSequenceBy` + `formatInvoiceNumber`, so
   *     this method does NOT call `nextInvoiceNumber` (collapses 1200
   *     individual hits on the per-school sequence row into ONE per-job
   *     reservation — Sprint E.1 audit BLOCKER #1).
   *   - Caller passes a per-job cached `schoolName` so this method does
   *     NOT re-fetch identity for every student (audit HIGH #3 — 1200
   *     students × 2 identity calls = 2400 HTTP).
   *   - Worker creates DRAFTS (operator decision 1 — operator reviews
   *     before issuing). `autoIssue` is hard-coded false here.
   *
   * Same validation/duplicate/discount semantics as `generate()` —
   * identical entity shape so a draft created by the worker is
   * indistinguishable from one created by the sync path.
   */
  async generateForBulkWorker(
    schoolId: string,
    dto: GenerateInvoiceDto & {
      preAllocatedInvoiceNumber: string;
      cachedSchoolName: string;
      cachedCurrency: string;
    },
    context: RequestContext,
    agreementMemo?: AgreementResolutionMemo,
    siblingMemo?: SiblingDiscountMemo,
    families?: FeeFamilies,
    assignedFeeIds?: ReadonlySet<string>,
  ): Promise<Invoice> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // 1. Fee structures (caller may have pre-fetched, but we re-validate
    // shape against the dto here; the per-job cache lives in the worker).
    const loadedFees = await this.feeStructuresService.getByIds(
      schoolId,
      dto.feeStructureIds,
      context,
    );
    if (loadedFees.length !== dto.feeStructureIds.length) {
      const foundIds = new Set(loadedFees.map((f) => f.feeStructureId));
      const missing = dto.feeStructureIds.filter((id) => !foundIds.has(id));
      throw new NotFoundException(`Fee structures not found: ${missing.join(', ')}`);
    }
    await this.assertBillable(schoolId, loadedFees, dto.academicYear, context);
    assertPeriodForPeriodicFees(loadedFees, dto.billingPeriod);
    await this.assertMonthsBilled(schoolId, loadedFees, dto.billingPeriod, context);
    const feeStructures = await this.atTypedAmounts(await this.pricesInForce(schoolId, loadedFees, dto, context), dto, context);
    const oversized = discountsExceedingLine(feeStructures, dto.discounts);
    if (oversized) throw oversized.error;

    // 1a. #477 — grade-compatibility safety net, mirroring generate():1156.
    // The worker narrows the fee set per student before calling in, so this
    // should never fire; it exists so a caller that forgets to filter fails
    // loudly instead of billing a student for another grade's fees.
    if (dto.gradeLevel) {
      for (const fs of feeStructures) {
        if (fs.gradeLevels.length > 0 && !fs.gradeLevels.includes(dto.gradeLevel)) {
          throw new BadRequestException(
            `Fee structure "${fs.name}" (${fs.feeStructureId}) is not applicable to grade ${dto.gradeLevel}. Valid grades: ${fs.gradeLevels.join(', ')}`,
          );
        }
      }
    }

    // 1a'. #1589 — the same opt-in safety net: the worker drops unassigned
    // opt-in fees per student before calling in.
    const optInFees = feeStructures.filter(isOptInFee);
    if (optInFees.length > 0) {
      const assigned = assignedFeeIds ?? await this.assignedOptInFeeIds(
        schoolId, dto.studentId, optInFees, dto.issuedDate || await this.schoolToday(context), context,
        await this.stayPeriodFor(schoolId, dto, optInFees, context),
      );
      const unassigned = optInFees.filter(fs => !assigned.has(fs.feeStructureId));
      if (unassigned.length > 0) {
        throw new BadRequestException({
          code: FinanceErrors.FEE_NOT_ASSIGNED,
          message: notAssignedMessage(unassigned),
          feeStructureIds: unassigned.map(fs => fs.feeStructureId),
        });
      }
    }

    // 1b. EPIC-FB settled semantics hook — same partition/suppress/append
    // as generate(); the worker passes ONE memo per job. Runs before the
    // step-4 gradeLevel snapshot (PR-CA convention). A 409 AGREEMENT_ACTIVE
    // thrown here is recorded by the worker as an agreement_blocked skip.
    // FIN-AG.17 — undefined: the planner takes the school's today.
    const billingDate = dto.issuedDate;
    // The worker never bypasses (overrideAgreement is a manual-path affordance
    // only), so planAgreementPricing returns a plan or null here — but handle
    // the marker defensively for symmetry with generate().
    const decision = await this.planAgreementPricing(
      schoolId,
      dto.studentId,
      billingDate,
      feeStructures,
      undefined,
      context,
      agreementMemo,
    );
    const bypassMarker = decision.bypass;
    const agreementPlan = decision.plan;
    if (decision.alreadyPriced) {
      const priced = decision.alreadyPriced;
      const droppedIds = new Set(priced.feeStructureIds);
      for (let i = feeStructures.length - 1; i >= 0; i--) {
        if (droppedIds.has(feeStructures[i].feeStructureId)) feeStructures.splice(i, 1);
      }
      if (feeStructures.length === 0 && (dto.customLineItems ?? []).length === 0) {
        throw agreementActiveConflict(priced.agreementId, priced.coveredFeeTypes, priced);
      }
    }
    const rangeOf = dto.billingPeriod ? await this.periodRangeResolver(schoolId, dto.academicYear, feeStructures, context) : undefined;
    const agreementInvoices = this.agreementResolver && dto.academicYear
      ? otherChainAgreementInvoices(await this.scanStudentInvoices(schoolId, dto.studentId, context), agreementPlan)
      : [];
    if (agreementInvoices.length > 0) {
      const pricedFee = findAgreementPricedFee(
        agreementInvoices,
        [...feeStructures, ...await this.wholeTermFees(schoolId, agreementInvoices, agreementPlan, feeStructures, context)],
        {
          academicYear: dto.academicYear,
          academicYearId: await this.academicYearIdOf(schoolId, dto.academicYear, context, siblingMemo),
          billingPeriod: dto.billingPeriod,
        },
        families ?? await this.feeStructuresService.getFeeFamilies(schoolId, feeStructures, context),
        rangeOf,
        await this.boundMatch(schoolId, feeStructures, context),
      );
      if (pricedFee) throw feePricedByAgreementError(pricedFee);
    }

    // 2–3. Lines, totals and tax summary — the builder generate() uses.
    const { lineItems, subtotal, discountTotal, taxTotal, grandTotal, taxSummary } =
      await this.buildInvoiceLines(
        schoolId,
        dto.studentId,
        feeStructures,
        agreementPlan,
        dto,
        context,
        siblingMemo,
        await this.proRateOrRefuse(schoolId, dto, feeStructures, context),
      );

    // 4. Resolve student + account. The studentInfo HTTP call is per-
    //    student (we don't cache here because the worker passes
    //    studentInfo via the dto.gradeLevel field when known; the
    //    fall-back identity hop for grade resolution is unavoidable
    //    in V1).
    const contextWithSchool = { ...context, schoolId };
    const studentInfo = await this.identityClient.getStudentInfo(dto.studentId, contextWithSchool, { strict: true });
    // After FIN-1.15 academics answers 404 for a student who is not at this
    // school, so an unconfirmed student is refused as not in school (F-19).
    assertStudentConfirmedInSchool(studentInfo, dto.studentId, schoolId);
    const resolvedStudentName = `${studentInfo.firstName} ${studentInfo.lastName}`.trim();
    const snapshotGradeLevel: string | undefined =
      dto.gradeLevel || studentInfo.gradeLevel || undefined;
    const gradeLevelResolutionStatus: 'resolved' | 'unresolved' = snapshotGradeLevel
      ? 'resolved'
      : 'unresolved';

    const account = await this.studentAccountsService.getOrCreate(
      schoolId,
      dto.studentId,
      resolvedStudentName,
      context,
    );

    const now = new Date().toISOString();
    const issuedDate = dto.issuedDate || (await this.schoolToday(context));

    // 5. Worker creates DRAFTS only (operator decision 1).
    const entity = createInvoiceEntity(
      context.tenantId,
      schoolId,
      {
        invoiceNumber: dto.preAllocatedInvoiceNumber,
        studentAccountId: account.accountId,
        studentId: account.studentId,
        studentName: resolvedStudentName,
        schoolName: dto.cachedSchoolName,
        academicYear: dto.academicYear,
        academicYearId: (dto as GenerateInvoiceInput).academicYearId,
        billingPeriod: dto.billingPeriod,
        billingPeriodRange: rangeOf?.(dto.billingPeriod),
        lineItems,
        subtotal: Math.round(subtotal * 100) / 100,
        taxTotal: Math.round(taxTotal * 100) / 100,
        discountTotal: Math.round(discountTotal * 100) / 100,
        grandTotal: Math.round(grandTotal * 100) / 100,
        dueDate: this.resolveDueDate(dto.dueDate, feeStructures, issuedDate),
        issuedDate,
        status: 'draft',
        notes: dto.notes,
        taxSummary,
        enrollmentId: dto.enrollmentId,
        gradeLevel: snapshotGradeLevel,
        gradeLevelResolutionStatus,
        includeBalanceBroughtForward: dto.includeBalanceBroughtForward,
        ...(agreementPlan
          ? {
              feeOverrideMode: 'agreement' as const,
              agreementId: agreementPlan.agreementId,
              agreementVersion: agreementPlan.agreementVersion,
              agreementChainId: agreementPlan.agreementChainId,
              ...agreementPlan.provenance,
            }
          : {}),
        statusHistory: [],
        currency: dto.cachedCurrency,
      },
      context.userId,
    );

    // A lock 409 (concurrent generation) is a ConflictException, which the
    // worker records as a failed student rather than retrying it.
    assertNoNegativeAmounts(entity);
    await this.persistInvoice(client, entity, {
      agreementPlan,
      bypassMarker,
      context,
      families: families ?? (entity.billingPeriodKey || feeStructures.some(isYearly)
        ? await this.feeStructuresService.getFeeFamilies(schoolId, feeStructures, context)
        : undefined),
      feeStructures,
    });

    this.eventsService
      .publishInvoiceGenerated(
        context.tenantId,
        schoolId,
        entity.invoiceId,
        dto.preAllocatedInvoiceNumber,
        account.studentId,
        entity.grandTotal,
      )
      .catch((err) => this.logger.error(`Failed to publish InvoiceGenerated: ${err.message}`));

    return invoiceEntityToDto(entity);
  }

  /**
   * #2361 — before a run of drafts (a grade and a billing period) is issued:
   * which of its drafts would charge a student a fee already on another live
   * invoice of theirs (issued, paid, overdue or another draft), by the
   * billed-twice rule (`billed-twice.ts`). Reads the grade's drafts (GSI14),
   * then each of the run's students' invoices of the run's years (GSI2).
   */
  async draftDuplicates(
    schoolId: string,
    query: { gradeLevel: string; billingPeriod: string; academicYear?: string },
    context: RequestContext,
  ): Promise<DraftDuplicatesResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const runKey = normaliseBillingPeriod(query.billingPeriod);
    const filterParts = ['#status = :draft', 'schoolId = :schoolId'];
    const values: Record<string, unknown> = { ':draft': 'draft', ':schoolId': schoolId };
    if (query.academicYear) {
      const academicYearLabels = await this.yearLabels(schoolId, query.academicYear, context);
      pushYearFilter({ academicYear: query.academicYear, academicYearLabels }, filterParts, values);
    }
    const run: InvoiceEntity[] = [];
    let truncated = false;
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= DRAFT_DUPLICATES_MAX_PAGES) {
        truncated = true;
        break;
      }
      const result = await this.dynamoDBClient.queryGSI<InvoiceEntity>(
        client,
        'GSI14',
        GSIKeyBuilder.schoolGradeScope(context.tenantId, schoolId, query.gradeLevel) as string,
        'INVOICE#',
        'begins_with',
        filterParts.join(' AND '),
        values,
        { '#status': 'status' },
        500,
        true,
        decodeCursor(cursor),
      );
      run.push(...result.items.filter((inv) => billingPeriodKeyOf(inv) === runKey));
      if (!result.lastEvaluatedKey) break;
      cursor = result.lastEvaluatedKey;
    }

    let studentIds = [...new Set(run.map((inv) => inv.studentId))];
    if (studentIds.length > DRAFT_DUPLICATES_MAX_STUDENTS) {
      truncated = true;
      studentIds = studentIds.slice(0, DRAFT_DUPLICATES_MAX_STUDENTS);
    }
    const years = new Set(run.map((inv) => inv.academicYear).filter(Boolean));
    const ownYears = run.map((inv) => inv.academicYearId).filter((id): id is string => !!id);
    for (const year of [...years]) {
      for (const label of (await this.yearLabels(schoolId, year, context)) ?? []) years.add(label);
    }
    for (const id of ownYears) years.add(id);
    const byId = new Map(run.map((inv) => [inv.invoiceId, inv]));
    const runIds = new Set(byId.keys());
    for (let i = 0; i < studentIds.length; i += LIST_FOR_STUDENTS_CONCURRENCY) {
      const batch = studentIds.slice(i, i + LIST_FOR_STUDENTS_CONCURRENCY);
      const reads = await Promise.all(
        batch.map((studentId) =>
          this.queryStudentInvoicesExhaustive(client, studentId, 'schoolId = :schoolId', { ':schoolId': schoolId }, undefined, true, context)
            .catch((err: unknown) => {
              if (!(err instanceof ConflictException)) throw err;
              truncated = true;
              return [] as InvoiceEntity[];
            }),
        ),
      );
      for (const inv of reads.flat()) {
        const sameRunYear = years.has(inv.academicYear) || (!!inv.academicYearId && years.has(inv.academicYearId));
        if (sameRunYear && !byId.has(inv.invoiceId)) byId.set(inv.invoiceId, inv);
      }
    }

    const [catalogs, families] = await Promise.all([
      Promise.all([...years].map((year) => this.feeStructuresService.listAllForYear(schoolId, year, context))),
      studentIds.length ? this.identityClient.listFamilies(schoolId, context) : Promise.resolve([]),
    ]);
    const catalog = catalogs.flat();
    const rule = feeRuleFromCatalog(catalog);
    const names = new Map<string, string>();
    for (const fs of catalog) {
      const key = rule.feeKeyOf(fs.feeStructureId);
      if (!names.has(key) || (fs.isActive && !fs.deletedAt)) names.set(key, fs.name);
    }
    const familyOf = new Map<string, string>();
    for (const f of families ?? []) for (const id of f.memberStudentIds) familyOf.set(id, f.id);

    const summary = draftRunDuplicates(
      findBilledTwice([...byId.values()], rule),
      runIds,
      (key) => names.get(key) ?? key,
      (studentId) => familyOf.get(studentId),
    );
    return {
      schoolId,
      gradeLevel: query.gradeLevel,
      billingPeriod: query.billingPeriod,
      draftCount: run.length,
      familiesKnown: families !== null,
      ...summary,
      truncated,
    };
  }

  /**
   * Bulk issue draft invoices — transitions each to 'issued' and posts ledger entries.
   */
  async bulkIssue(
    schoolId: string,
    invoiceIds: string[],
    context: RequestContext,
  ): Promise<{ issued: number; failed: number; errors: string[] }> {
    let issued = 0;
    let failed = 0;
    const errors: string[] = [];

    // Each invoice is its own issue call (about 4 DynamoDB round trips), run 10 at a time
    // inside the 29 s API Gateway limit; 100 leaves the request well clear of it.
    const ids = [...new Set(invoiceIds)];
    if (ids.length > BULK_ISSUE_MAX_INVOICES) {
      throw new BadRequestException({
        code: FinanceErrors.BULK_ISSUE_TOO_MANY,
        message: `Issue at most ${BULK_ISSUE_MAX_INVOICES} invoices per request; got ${ids.length}. Send the list in smaller parts.`,
        params: { max: BULK_ISSUE_MAX_INVOICES },
      });
    }

    const BATCH_SIZE = 10;
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);

      const results = await Promise.allSettled(
        batch.map(async (invoiceId) => {
          await this.issue(schoolId, invoiceId, context);
        }),
      );

      for (const result of results) {
        if (result.status === 'fulfilled') {
          issued++;
        } else {
          failed++;
          errors.push(result.reason?.message || 'Unknown error');
        }
      }
    }

    this.logger.log(
      `Bulk issue complete: ${issued} issued, ${failed} failed`,
    );
    return { issued, failed, errors };
  }

  /**
   * EPIC-FB FB-0.3(a) — bulk-cancel stale draft invoices (live finding L3:
   * 94% of pilot invoices were drafts with no lifecycle policy).
   *
   * Only `status = 'draft'` rows are eligible — enforced twice: the GSI1
   * query targets the `INVOICE#draft#` sort-key prefix, and each cancel
   * carries a `#status = :draft` ConditionExpression so a draft issued
   * between query and write is skipped, never cancelled.
   *
   * `dryRun` (default true at the controller) reports what WOULD be
   * cancelled with zero writes. Non-dry-run cancels via the existing
   * status-transition shape (statusHistory entry with the acting operator
   * + reason 'bulk_draft_cleanup'), in batches of individual UpdateItems
   * (no transactWrite — items are independent, so per-item optimistic
   * conditions respect DDB limits without a 100-item ceiling).
   */
  async bulkCancelDrafts(
    schoolId: string,
    options: { olderThanDays?: number; academicYear?: string; dryRun: boolean },
    context: RequestContext,
  ): Promise<{ matched: number; cancelled: number; dryRun: boolean; sample: string[] }> {
    if (
      options.olderThanDays !== undefined &&
      (!Number.isInteger(options.olderThanDays) || options.olderThanDays < 0)
    ) {
      throw new BadRequestException('olderThanDays must be a non-negative integer');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};
    if (options.academicYear) {
      const academicYearLabels = await this.yearLabels(schoolId, options.academicYear, context);
      pushYearFilter({ academicYear: options.academicYear, academicYearLabels }, filterParts, filterValues);
    }
    if (options.olderThanDays !== undefined) {
      // Draft "age" anchors on createdAt (drafts carry an issuedDate that is
      // just the creation day, so createdAt is the unambiguous clock).
      const cutoff = new Date(
        Date.now() - options.olderThanDays * 24 * 60 * 60 * 1000,
      ).toISOString();
      filterParts.push('createdAt <= :cutoff');
      filterValues[':cutoff'] = cutoff;
    }

    // Collect matching drafts. MAX_ITEMS guards against runaway partitions;
    // the live worst case (1,190 drafts) is well inside it.
    const MAX_ITEMS = 10_000;
    const matchedDrafts: InvoiceEntity[] = [];
    let lastKey: Record<string, any> | undefined;
    do {
      const result = await this.dynamoDBClient.queryGSI<InvoiceEntity>(
        client,
        'GSI1',
        gsi1pk,
        'INVOICE#draft#',
        'begins_with',
        filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
        Object.keys(filterValues).length > 0 ? filterValues : undefined,
        undefined,
        500,
        false,
        lastKey,
      );
      matchedDrafts.push(...result.items);
      lastKey = result.lastEvaluatedKey
        ? JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString())
        : undefined;
    } while (lastKey && matchedDrafts.length < MAX_ITEMS);

    const sample = matchedDrafts.slice(0, 10).map(inv => inv.invoiceNumber);

    if (options.dryRun) {
      this.logger.log(
        `bulkCancelDrafts DRY RUN schoolId=${schoolId} matched=${matchedDrafts.length}`,
      );
      return { matched: matchedDrafts.length, cancelled: 0, dryRun: true, sample };
    }

    let cancelled = 0;
    const BATCH_SIZE = 10;
    for (let i = 0; i < matchedDrafts.length; i += BATCH_SIZE) {
      const batch = matchedDrafts.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(inv => this.cancelDraftInvoice(client, inv, context)),
      );
      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        if (result.status === 'fulfilled') {
          cancelled++;
        } else {
          const reason = result.reason as { name?: string; message?: string } | undefined;
          if (reason?.name === 'ConditionalCheckFailedException') {
            // Draft was issued/mutated between query and write — correct skip.
            continue;
          }
          this.logger.warn(
            `bulkCancelDrafts: cancel failed invoiceId=${batch[j].invoiceId}: ` +
              `${reason?.message ?? 'Unknown error'}`,
          );
        }
      }
    }

    this.logger.log(
      `bulkCancelDrafts schoolId=${schoolId} matched=${matchedDrafts.length} cancelled=${cancelled}`,
    );
    return { matched: matchedDrafts.length, cancelled, dryRun: false, sample };
  }

  private async cancelDraftInvoice(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    invoice: InvoiceEntity,
    context: RequestContext,
  ): Promise<void> {
    const now = new Date().toISOString();
    const updateExpression =
      'SET #status = :cancelled, gsi1sk = :gsi1sk, updatedAt = :now, updatedBy = :by, ' +
      'amountDue = :zero, ' +
      '#v = #v + :one, statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntry)';
    const exprValues: Record<string, any> = {
      ':cancelled': 'cancelled',
      ':draft': 'draft',
      ':zero': 0,
      ':gsi1sk': GSIKeyBuilder.entitySort('INVOICE', `cancelled#${invoice.dueDate}`),
      ':now': now,
      ':by': context.userId,
      ':one': 1,
      ':currentVersion': invoice.version,
      ':emptyList': [],
      ':historyEntry': [
        {
          from: 'draft',
          to: 'cancelled',
          changedAt: now,
          changedBy: context.userId,
          reason: 'bulk_draft_cleanup',
        },
      ],
    };
    const conditionExpression = '#status = :draft AND #v = :currentVersion';
    const exprNames = { '#status': 'status', '#v': 'version' };

    // BH-1.1 — agreement invoices release their per-term lock atomically with
    // the cancel (draft→cancelled is a DEAD transition). Standard invoices
    // (no agreementChainId) keep the bare updateItem — byte-identical path.
    if (invoice.agreementChainId || invoice.periodClaimKeys?.length) {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: this.dynamoDBClient.getTableName(),
            Key: { tenantId: invoice.tenantId, entityKey: invoice.entityKey },
            UpdateExpression: updateExpression,
            ExpressionAttributeValues: exprValues,
            ExpressionAttributeNames: exprNames,
            ConditionExpression: conditionExpression,
          },
        },
        ...this.agreementLockDeleteItems(invoice),
        ...this.periodClaimDeleteItems(invoice),
      ]);
    } else {
      await this.dynamoDBClient.updateItem(
        client,
        invoice.tenantId,
        invoice.entityKey,
        updateExpression,
        exprValues,
        conditionExpression,
        exprNames,
      );
    }

    this.eventsService
      .publishInvoiceStatusChanged(
        invoice.tenantId,
        invoice.schoolId,
        invoice.invoiceId,
        'draft',
        'cancelled',
      )
      .catch(err =>
        this.logger.error(`Failed to publish InvoiceStatusChanged: ${err.message}`),
      );
  }

  /**
   * Stream all invoices as CSV for export.
   * Returns a Node.js Readable stream with CSV data.
   */
  async *streamInvoicesCsvRows(
    schoolId: string,
    context: RequestContext,
    /** #1948 — only these students' invoices (a saved group); absent means the whole school. */
    onlyStudentIds?: ReadonlySet<string>,
  ): AsyncGenerator<string> {

    // CSV header
    yield 'Invoice #,Student,Grand Total,Credits/Adjustments,Amount Paid,Amount Due,Status,Due Date,Issued Date,Academic Year\n';

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    let lastKey: Record<string, any> | undefined;
    let totalRows = 0;
    const MAX_ROWS = 10000;

    do {
      const result = await this.dynamoDBClient.queryGSI<InvoiceEntity>(
        client,
        'GSI1',
        gsi1pk,
        'INVOICE',
        'begins_with',
        undefined,
        undefined,
        undefined,
        100, // Page size
        false,
        lastKey,
      );

      for (const entity of result.items) {
        if (totalRows >= MAX_ROWS) break;
        if (onlyStudentIds && !onlyStudentIds.has(entity.studentId)) continue;
        yield `${csvCell(entity.invoiceNumber)},${csvCell(entity.studentName)},${entity.grandTotal},${entity.amountCredited ?? 0},${entity.amountPaid},${entity.amountDue},${csvCell(entity.status)},${csvCell(entity.dueDate)},${csvCell(entity.issuedDate)},${csvCell(entity.academicYear || '')}\n`;
        totalRows++;
      }

      // Hotfix 2026-05-24 — base64 decode (see dashboard.service.ts:387
      // for the contract reference). Same bug pattern, same fix.
      lastKey = result.lastEvaluatedKey
        ? JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString())
        : undefined;
    } while (lastKey && totalRows < MAX_ROWS);
  }

  /**
   * The active or paid invoice that makes billing this student again a
   * duplicate: same student and billing period, already billing any of the
   * requested fees (named in `feeStructureIds`). Null when there is none.
   *
   * The same-period guard behind single generation and the invoice preview;
   * the bulk paths and the billable-fees read apply the same rule
   * (`findPeriodDuplicate`) to the scan they already hold.
   *
   * Round-3 C3 — reads the student's GSI2 invoice partition to exhaustion
   * via the review-F2 helper (page size 100, 25-page cap → 409
   * INVOICE_SCAN_LIMIT_EXCEEDED). The prior single limit-100 page could
   * miss the duplicate deeper in the partition (DDB applies Limit before
   * any filtering) and silently double-generate.
   */
  async findDuplicateInvoice(
    schoolId: string,
    studentId: string,
    feeStructureIds: string[],
    billingPeriod: string | undefined,
    context: RequestContext,
    adHocLines?: ReadonlyArray<{ name: string; feeType: AdHocFeeType }>,
    families?: FeeFamilies,
    rangeOf?: PeriodRangeOf,
  ): Promise<{ invoiceId: string; invoiceNumber: string; feeStructureIds: string[] } | null> {
    if (!billingPeriod) return null; // No billing period → no duplicate check

    const invoices = await this.scanStudentInvoices(schoolId, studentId, context);
    const duplicate = findPeriodDuplicate(invoices, feeStructureIds, billingPeriod, adHocLines, families, rangeOf);
    return duplicate
      ? {
          invoiceId: duplicate.invoiceId,
          invoiceNumber: duplicate.invoiceNumber,
          feeStructureIds: billedFeeIds(duplicate, feeStructureIds, families),
        }
      : null;
  }

  /** Every invoice row for the student (GSI2, read to exhaustion). */
  /** FIN-AG.17 — today in the tenant's timezone (UTC when it is unknown; never throws). */
  async schoolToday(context: RequestContext): Promise<string> {
    return schoolToday(this.identityClient, context);
  }

  /** The student index spans schools, so only the billing school's invoices count. */
  private async scanStudentInvoices(schoolId: string, studentId: string, context: RequestContext): Promise<InvoiceEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const invoices = await this.queryStudentInvoicesExhaustive(client, studentId, undefined, undefined, undefined, false, context);
    return invoices.filter(inv => !inv.schoolId || inv.schoolId === schoolId);
  }

  /**
   * The invoice a bulk run treats as already billing this student: one in
   * the period covering the student's own applicable fees (not the whole
   * batch's — a batch with a grade-2-only fee would otherwise never match a
   * grade-3 student's invoice, and re-bill them), else one billing an
   * applicable one-time or annual fee this academic year. Each fee matches
   * under any id of its family (`families`). One scan answers all three.
   */
  async findBulkDuplicate(
    schoolId: string,
    studentId: string,
    applicableFees: FeeStructureEntity[],
    dto: {
      billingPeriod?: string;
      academicYear?: string;
      /** The year's id, so invoices that stored it instead of the label are in the year. */
      academicYearId?: string;
      customLineItems?: ReadonlyArray<{ name: string; feeType: AdHocFeeType }>;
    },
    context: RequestContext,
    families: FeeFamilies,
    rangeOf?: PeriodRangeOf,
  ): Promise<{ invoiceId: string; invoiceNumber: string; status: InvoiceStatus } | null> {
    const idsOf = (frequency: string) =>
      applicableFees.filter(fs => fs.frequency === frequency && billedOnce(fs)).map(fs => fs.feeStructureId);
    const oneTimeIds = idsOf('one_time');
    const annualIds = idsOf('annual');
    const yearly = dto.academicYear && oneTimeIds.length + annualIds.length > 0;
    if (!dto.billingPeriod && !yearly) return null;

    const invoices = await this.scanStudentInvoices(schoolId, studentId, context);
    const period = findPeriodDuplicate(
      invoices,
      applicableFees.map(fs => fs.feeStructureId),
      dto.billingPeriod,
      dto.customLineItems,
      families,
      rangeOf,
    );
    if (period) return { invoiceId: period.invoiceId, invoiceNumber: period.invoiceNumber, status: period.status };

    const bound = yearly ? await this.boundMatch(schoolId, applicableFees, context) : undefined;
    const [yearlyBilled] = [
      ...findBilledOneTimeFees(invoices, oneTimeIds, dto.academicYear, families, dto.academicYearId, bound).values(),
      ...findBilledAnnualFees(invoices, annualIds, dto.academicYear, families, dto.academicYearId, bound).values(),
    ];
    return yearlyBilled
      ? { invoiceId: yearlyBilled.invoiceId, invoiceNumber: yearlyBilled.invoiceNumber, status: yearlyBilled.status }
      : null;
  }

  /**
   * The status changes a plain edit may make. Issuing posts the debit and is
   * `issue()`; paid and partially paid are set only by a payment. Allowing
   * either here would change what a family owes with no ledger entry.
   */
  private validateStatusTransition(current: string, target: string): void {
    const allowed: Record<string, string[]> = {
      draft: ['cancelled'],
      issued: ['overdue', 'cancelled'],
      partially_paid: ['overdue', 'cancelled', 'written_off'],
      overdue: ['written_off', 'cancelled'],
      paid: [],
      cancelled: [],
      written_off: [],
    };

    if (!allowed[current]?.includes(target)) {
      const hint =
        target === 'issued'
          ? ' Issue the invoice instead.'
          : target === 'paid' || target === 'partially_paid'
            ? ' Record a payment instead.'
            : '';
      throw new BadRequestException({
        code: FinanceErrors.INVOICE_STATUS_TRANSITION,
        message:
          `Cannot change invoice status from '${current}' to '${target}'.${hint} ` +
          `Allowed: ${(allowed[current] || []).join(', ') || 'none'}`,
        params: { current, target, allowed: allowed[current] || [] },
      });
    }
  }
}

const PRO_RATE_REFUSAL_CODES: Record<ProRateRefusal['reason'], string> = {
  BEFORE_JOINING: FinanceErrors.BILLED_BEFORE_JOINING,
  JOIN_OUTSIDE_YEAR: FinanceErrors.JOIN_DATE_OUTSIDE_YEAR,
  PERIOD_NOT_MAPPED: FinanceErrors.BILLING_PERIOD_NOT_MAPPED,
};

function proRateRefusalError(refusal: ProRateRefusal): BadRequestException {
  return new BadRequestException({
    code: PRO_RATE_REFUSAL_CODES[refusal.reason],
    message: refusal.message,
    feeStructureIds: refusal.feeStructureIds,
  });
}

/** The fees a student is assigned, with each hostel fee their stays touch added and each they miss removed. */
function applyStays(assigned: ReadonlySet<string> | undefined, settled: StaySettlement): ReadonlySet<string> {
  const out = new Set(assigned ?? []);
  for (const id of settled.touched) out.add(id);
  for (const id of settled.missed) out.delete(id);
  return out;
}
