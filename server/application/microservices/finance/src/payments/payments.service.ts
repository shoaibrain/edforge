import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { recorderName } from './recorder-name';
import { csvCell } from '@aibrains/shared-types';
import { financeSwitchOn } from '../common/flags/finance-flags';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import type { RefundRequestEntity } from '../common/entities/refund-request.entity';
import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { TransactItem } from '../common/services/dynamodb-client.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PdfLogoOptimizerService } from '../common/services/pdf-logo-optimizer.service';
import { SequenceService } from '../common/services/sequence.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { renderReceiptToPdfBuffer } from './receipt-pdf.renderer';
import { creditedAtReceipt } from './receipt-credits';
import { receiptState, type ReceiptState } from './receipt-state';
import type {
  ReceiptTemplateConfig,
  Archetype as PdfArchetype,
} from '@aibrains/pdf-renderer';

/**
 * Derive a BCP-47 locale string from a template's `labelLanguages` tuple
 * — defensive against malformed JSON-boundary input. Mirror of the helper
 * in invoices.service.ts (Sprint C.1.5 CodeRabbit catch). Lockstep
 * implementation; if one changes, change both.
 */
function resolvePrimaryLocale(labelLanguages: unknown): string {
  if (!Array.isArray(labelLanguages) || labelLanguages.length === 0) {
    return 'en-US';
  }
  return labelLanguages[0] === 'ne' ? 'ne-NP' : 'en-US';
}
import { planPaymentAllocation, round2 } from './payment-allocation.planner';
import { GatewayAdapterRegistryService } from '../payment-gateways/adapters/gateway-adapter-registry.service';
import { PaymentGatewaysService } from '../payment-gateways/payment-gateways.service';
import type { GatewayVerifyResult } from '../payment-gateways/adapters/gateway-adapter.interface';
import {
  PaymentEntity,
  PaymentApplication,
  PaymentIdempotencySentinel,
  RefundIdempotencySentinel,
  createRefundIdempotencySentinel,
  RefundData,
  createPaymentEntity,
  createPaymentIdempotencySentinel,
  PAYMENT_IDEMPOTENCY_TTL_HOURS,
} from '../common/entities/payment.entity';
import { InvoiceEntity } from '../common/entities/invoice.entity';
import { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { paymentEntityToDto } from '../common/mappers/payment.mapper';
import { clampLimit, QUERY_PAGE_SIZE, searchTerm, localIsoDate } from '@app/common-utils';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import {
  compareWalkKeys, decodeWalk, matchStudents, numberSearch, resumeAt, searchableStudents, SEARCH_STUDENTS_PER_REQUEST,
  walkSubjects, type MatchedStudent,
} from '../common/search/finance-search';
import type {
  Payment,
  PaymentTarget,
  Receipt,
  RecordManualPaymentDto,
  SetChequeClearanceDto,
  CreateRefundWithModeDto,
  InvoiceAdjustment,
  InitiatePaymentRequest,
  InitiatePaymentResponse,
  InitiateMultiPaymentRequest,
  InitiateMultiPaymentResponse,
  VerifyPaymentResponse,
} from '@aibrains/shared-types';
import {
  loadReceiptSources,
  previousBalanceLabel,
  receiptInvoiceLabel,
  receiptIsAllocation,
  type ReceiptSourceLoaders,
} from './receipt-sources';
import { paidPerInvoice, refundWouldStrandMoney, refundedFromInvoice } from './payment-shape';
import { resolvePaymentTargets, targetSummary, type PaymentTargetLoaders } from './payment-targets';
import { addOpeningSettlement } from './opening-settlement';
import { assertSplitStillFits, planMultiBillSplit, type SplitApplication } from './multi-bill-split';
import { gatewayDisplayName } from './gateway-display';
import { requestHash } from '../common/utils/request-hash';
import { schoolToday } from '../common/utils/school-today';
import { isValidTimeZone } from '../common/utils/local-date.util';
import { schoolDayOfStored } from '../common/utils/school-days';
import { addMoney, cmpMoney, subMoney, sumMoney } from '../common/utils/money';
import { resolveTenantCurrency } from '../common/utils/tenant-currency';
import { FinanceErrors } from '../common/errors/finance-errors';
import { financeFlagOn } from '../common/flags/finance-flags';
import { assertConcessionApprover } from '../common/utils/concession-approver';
import { actDirectly, moneyRulesOn, moneyStanding, assertMayAsk } from '../common/utils/money-approval';
import { drawerCloseKey } from './drawer-closes.service';
import { invoiceAmountCredited, invoiceAmountDue } from '../common/utils/invoice-amounts';
import { planCounterDiscount, type CounterDiscountPlan } from '../invoices/counter-discount';

/**
 * LILI-BUG #501 — bounds for the `findPendingForInvoice` exhaustion loop.
 * A pending gateway session is only actionable for 60 minutes, so the recent
 * end of the partition is where a match lives; the cap keeps a school with
 * years of payment history from turning one duplicate check into an unbounded
 * read.
 */
const PENDING_PAYMENT_SCAN_PAGE_SIZE = 100;
const PENDING_PAYMENT_SCAN_MAX_PAGES = 20;

type InvoiceLeg = Extract<PaymentApplication, { targetType: 'invoice' }>;
/** `studentId` is null only on a row that never recorded whose balance it settled. */
type OpeningLeg = { studentId: string | null; amount: number };

/** Students whose previous balance this payment settled, without repeats. */
function previousBalanceStudentIds(payment: Pick<PaymentEntity, 'applications' | 'studentId'>): string[] {
  const ids = (payment.applications ?? [])
    .filter(a => a.targetType === 'opening_balance')
    .map(a => (a.targetType === 'opening_balance' ? a.studentId ?? payment.studentId : null))
    .filter((id): id is string => !!id);
  return [...new Set(ids)];
}

/**
 * #1484 — a receipt that lists a discount on another student's invoice may
 * only go to a caller who may see that student too.
 */
function withDiscountStudents(studentIds: string[], payment: Pick<Payment, 'discounts'>): string[] {
  return [...new Set([...studentIds, ...(payment.discounts ?? []).flatMap(d => (d.studentId ? [d.studentId] : []))])];
}

/** The most of a student's GSI2 a payment search reads per range. */
const STUDENT_PAYMENT_MAX_PAGES = 10;
/** Page size of the payments of a student or family: 10 unless asked, at most 50. */
const STUDENTS_PAYMENT_PAGE_DEFAULT = 10;
const STUDENTS_PAYMENT_PAGE_MAX = 50;

/** #894 — what a payment paid: an invoice, or a student's previous balance. A payment may be both. */
export type PaymentTargetKind = 'invoice' | 'previous_balance';

export interface PaymentListOptions {
  status?: string;
  gateway?: string;
  targetKind?: PaymentTargetKind;
  limit?: number;
  cursor?: string;
  /** Receipt number (`RCP…`), invoice number (`INV…`), or a student name or number. */
  search?: string;
}

export interface PaymentListPage {
  items: Payment[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
  partial?: boolean;
}

/**
 * What the adapter is asked with. Khalti looks a payment up by the reference it
 * gave at initiation, which the payment row keeps.
 */
export function providerCallbackData(
  payment: Pick<PaymentEntity, 'gateway' | 'metadata'>,
  callbackData: Record<string, string>,
): Record<string, string> {
  if (payment.gateway !== 'khalti') return callbackData;
  const { pidx: _sent, ...rest } = callbackData;
  const stored = payment.metadata?.gatewayPidx;
  return typeof stored === 'string' ? { ...rest, pidx: stored } : rest;
}

/** The status / gateway / grade filters, as a FilterExpression for an index read and as an in-memory predicate. */
function paymentListFilter(options: { status?: string; gateway?: string; gradeLevel?: string; targetKind?: PaymentTargetKind }): {
  expression: { filterExpression?: string; expressionAttributeValues?: Record<string, unknown>; expressionAttributeNames?: Record<string, string> };
  match: (p: PaymentEntity) => boolean;
} {
  const parts: string[] = [];
  const values: Record<string, unknown> = {};
  if (options.status) {
    parts.push('#status = :status');
    values[':status'] = options.status;
  }
  if (options.gateway) {
    parts.push('gateway = :gateway');
    values[':gateway'] = options.gateway;
  }
  if (options.gradeLevel) {
    parts.push('gradeLevel = :gradeLevel');
    values[':gradeLevel'] = options.gradeLevel;
  }
  return {
    expression: parts.length
      ? {
        filterExpression: parts.join(' AND '),
        expressionAttributeValues: values,
        ...(options.status ? { expressionAttributeNames: { '#status': 'status' } } : {}),
      }
      : {},
    match: p =>
      (!options.status || p.status === options.status) &&
      (!options.gateway || p.gateway === options.gateway) &&
      (!options.gradeLevel || p.gradeLevel === options.gradeLevel) &&
      (!options.targetKind || paysTargetKind(p, options.targetKind)),
  };
}

/** Whether the payment has a leg of this kind; a row from before applications is wholly its invoice's. */
export function paysTargetKind(p: Pick<PaymentEntity, 'applications' | 'invoiceId'>, kind: PaymentTargetKind): boolean {
  const apps = p.applications ?? [];
  if (apps.length === 0) return kind === 'invoice' && !!p.invoiceId;
  return apps.some(a => (kind === 'invoice' ? a.targetType === 'invoice' : a.targetType === 'opening_balance'));
}

const paidTime = (p: Pick<PaymentEntity, 'paidAt' | 'createdAt'>) => p.paidAt ?? p.createdAt;

/** Newest first, then by paymentId: the order of the payments of a student or family. */
function newestPaymentFirst(
  a: { paidAt: string; paymentId: string },
  b: { paidAt: string; paymentId: string },
): number {
  return b.paidAt.localeCompare(a.paidAt) || a.paymentId.localeCompare(b.paymentId);
}

/** The cursor of a payments-of-students page: the last payment's (paidAt, paymentId), base64 JSON. */
export function encodePaymentPosition(p: { paidAt: string; paymentId: string }): string {
  return Buffer.from(JSON.stringify({ paidAt: p.paidAt, paymentId: p.paymentId })).toString('base64');
}

export function decodePaymentPosition(cursor: string | undefined): { paidAt: string; paymentId: string } | undefined {
  if (!cursor) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
  } catch {
    parsed = undefined;
  }
  const position = parsed as { paidAt?: unknown; paymentId?: unknown } | undefined;
  if (typeof position?.paidAt !== 'string' || typeof position.paymentId !== 'string') {
    throw new BadRequestException({ code: FinanceErrors.INVALID_CURSOR, message: 'Invalid cursor' });
  }
  return { paidAt: position.paidAt, paymentId: position.paymentId };
}

/** Every student a payment names: its own, its previous-balance legs', its invoices'. */
function paymentStudentIds(p: PaymentEntity, targets: PaymentTarget[] | undefined): string[] {
  return [...new Set([p.studentId, ...previousBalanceStudentIds(p), ...(targets ?? []).map(t => t.studentId)]
    .filter((id): id is string => !!id))];
}

/** The first of `subjects` in walk order, ignoring absent ones. */
function firstInOrder<T extends MatchedStudent>(subjects: Array<T | undefined>): T | undefined {
  return subjects.filter((s): s is T => !!s).sort(compareWalkKeys)[0];
}

interface PaymentWalkPage {
  items: PaymentEntity[];
  targets: (PaymentTarget[] | undefined)[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
  partial?: boolean;
}

/** The CSV Invoice # cell: the invoice number or "N invoices", and/or "Previous balance" or "N previous balances". */
function csvTargetCell(targets: PaymentTarget[]): string {
  const invoiceNumbers = [...new Set(targets.flatMap(t => (t.kind === 'invoice' ? [t.invoiceNumber] : [])))];
  const previousBalances = new Set(targets.flatMap(t => (t.kind === 'previous_balance' ? [t.studentId] : []))).size;
  return [
    ...(invoiceNumbers.length === 1 ? invoiceNumbers : invoiceNumbers.length > 1 ? [`${invoiceNumbers.length} invoices`] : []),
    ...(previousBalances === 1 ? [previousBalanceLabel('en')] : previousBalances > 1 ? [`previous dues of ${previousBalances} students`] : []),
  ].join(' + ');
}

/** The cell for a row whose targets could not be resolved, from what the row itself records. */
function csvUnresolvedCell(entity: PaymentEntity): string {
  const invoiceCount = entity.applicationInvoiceIds?.length || (entity.invoiceId ? 1 : 0);
  return [
    ...(entity.invoiceId ? [entity.invoiceId.slice(0, 8)] : invoiceCount > 0 ? [`${invoiceCount} invoices`] : []),
    ...((entity.applications ?? []).some(a => a.targetType === 'opening_balance') ? [previousBalanceLabel('en')] : []),
  ].join(' + ');
}

/** How long a payment waits for the student's grade before recording it as unresolved. */
const GRADE_SNAPSHOT_TIMEOUT_MS = 1500;

/** FIN-5.7 — a refund can lower the charge of a live invoice, including a paid one. */
const ADJUSTABLE_BY_REFUND = new Set(['issued', 'partially_paid', 'overdue', 'paid']);

/**
 * FIN-3.6 — a refund key is bound to the payment, the amount and the reason;
 * FIN-5.7 — and to a `price_reduced` mode. A `return_money` refund hashes as
 * it did before modes existed.
 */
export function refundRequestHash(
  paymentId: string,
  dto: Pick<CreateRefundWithModeDto, 'amount' | 'reason' | 'mode' | 'bills' | 'returnMethod'>,
): string {
  return requestHash({
    paymentId,
    amount: dto.amount,
    reason: dto.reason,
    mode: dto.mode === 'price_reduced' ? dto.mode : undefined,
    bills: dto.bills,
    returnMethod: dto.returnMethod,
  });
}

/**
 * What an idempotency key promises not to change for a manual payment
 * (FIN-3.4): the money, where it goes, how and when it was paid. Notes and
 * references are free text a cashier may correct on a retry.
 */
export function manualPaymentRequestHash(dto: RecordManualPaymentDto): string {
  return requestHash({
    amount: dto.amount,
    gateway: dto.gateway,
    currency: dto.currency ?? null,
    paidDate: dto.paidDate ?? null,
    invoiceId: dto.invoiceId ?? null,
    familyId: (dto as { familyId?: string }).familyId ?? null,
    applications: dto.applications ? normaliseApplications(dto.applications) : null,
    // #1484 — only when present, so a request without discounts hashes as it did.
    discounts: dto.discounts ? normaliseDiscounts(dto.discounts) : undefined,
    discountReason: dto.discountReason,
  });
}

/** How long the same payment from the same cashier counts as the first one sent again. */
export const SAME_PAYMENT_MS = 5 * 60 * 1000;

/**
 * Who sent it and everything they sent but the key: the web makes a new key when
 * the payment form is reopened, so only the content says it is the same payment.
 * Anything different is another payment.
 */
function manualPaymentSendHash(dto: RecordManualPaymentDto, userId: string): string {
  return requestHash({
    userId,
    request: manualPaymentRequestHash(dto),
    referenceNumber: dto.referenceNumber?.trim() || null,
    notes: dto.notes?.trim() || null,
    payerName: dto.payerName ?? null,
    paidWith: dto.paidWith ?? null,
  });
}

/** The send record for this content: what was last recorded from it, and whether that still answers. */
interface SameSend {
  hash: string;
  seenPaymentId?: string;
  first?: PaymentEntity;
}

function normaliseDiscounts(discounts: ReadonlyArray<{ lineItemId: string; amount: number }>) {
  return discounts
    .map((d) => ({ lineItemId: d.lineItemId, amount: d.amount }))
    .sort((x, y) => x.lineItemId.localeCompare(y.lineItemId));
}

/**
 * The same allocation sent in another order, or with `targetType: 'invoice'`
 * written out, is the same request: hash what it means, not how it is shaped.
 */
function normaliseApplications(applications: NonNullable<RecordManualPaymentDto['applications']>) {
  return applications
    .map((a) =>
      a.targetType === 'opening_balance'
        ? { targetType: 'opening_balance', target: a.studentId, amount: a.amount }
        : {
            targetType: 'invoice',
            target: a.invoiceId,
            amount: a.amount,
            discounts: a.discounts ? normaliseDiscounts(a.discounts) : undefined,
            discountReason: a.discountReason,
          },
    )
    .sort((x, y) =>
      x.targetType === y.targetType
        ? x.target.localeCompare(y.target) || x.amount - y.amount
        : x.targetType.localeCompare(y.targetType),
    );
}

/** What a payment applied to, as the legs a reversal gives back. */
function reversalLegsOf(existing: PaymentEntity): { invoiceLegs: InvoiceLeg[]; openingLegs: OpeningLeg[] } {
  const invoiceLegs: InvoiceLeg[] = existing.applications
    ? existing.applications.filter((a): a is InvoiceLeg => a.targetType === 'invoice')
    : existing.invoiceId
      ? [{ targetType: 'invoice', invoiceId: existing.invoiceId, amount: existing.amount }]
      : [];
  const openingLegs: OpeningLeg[] = (existing.applications ?? [])
    .filter((a): a is Extract<PaymentApplication, { targetType: 'opening_balance' }> => a.targetType === 'opening_balance')
    .map(a => ({ studentId: a.studentId ?? existing.studentId, amount: a.amount }));
  return { invoiceLegs, openingLegs };
}

/** #655 — the refund request a refund closes, written in the refund's own transaction. */
export interface RefundRequestClose {
  refundRequestId: string;
  closedPaisa: number;
  /** The count read on the payment; absent before the first close. */
  closedBeforePaisa?: number;
  writes: TransactItem[];
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly displayNameCache = new Map<string, { name: string | null; until: number }>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: FinanceEventsService,
    private readonly sequenceService: SequenceService,
    private readonly invoicesService: InvoicesService,
    private readonly studentAccountsService: StudentAccountsService,
    private readonly gatewayRegistry: GatewayAdapterRegistryService,
    private readonly gatewayConfigService: PaymentGatewaysService,
    // Sprint C.1.6 — identityClient is needed for `getReceiptPdf` to fetch
    // branding + the current RECEIPT template. Injected alongside the
    // existing payment dependencies; IdentityClientService is already
    // listed in PaymentsModule.providers.
    private readonly identityClient: IdentityClientService,
    // Plan §5d — logo optimization for the individual-receipt PDF endpoint.
    // Symmetric with the parallel wiring in InvoicesService.
    private readonly pdfLogoOptimizer: PdfLogoOptimizerService,
  ) {}

  /**
   * Record a manual (offline) payment — cash, bank_transfer, cheque.
   * Atomically: create payment + update invoice(s) + record ledger entries.
   *
   * Two input shapes (exactly one, schema-enforced):
   *   - `invoiceId` — legacy single-target path, byte-identical behavior
   *     (pinned by payments.service.recordManualPayment.golden.spec.ts).
   *   - `applications[]` — an explicit list of targets: several invoices,
   *     students' previous balances, or both (one cheque settles several
   *     siblings' invoices and what they owed from before).
   *
   * The idempotency check runs BEFORE the branch: one key covers the
   * whole payment regardless of shape.
   */
  async recordManualPayment(
    schoolId: string,
    dto: RecordManualPaymentDto,
    context: RequestContext,
  ): Promise<Payment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const chequePending = dto.gateway === 'cheque' && (await financeFlagOn('finCheques', context.tenantId));

    // 1. Idempotency check
    const paymentRequestHash = manualPaymentRequestHash(dto);
    if (dto.idempotencyKey) {
      const existing = await this.findByIdempotencyKey(schoolId, dto.idempotencyKey, context, paymentRequestHash);
      if (existing) return this.withCurrentAmountDue(schoolId, this.replayPayment(existing), context);
    }

    // FIN-3.3 — after the replay check, so a retry of an accepted payment
    // still replays across the school's midnight.
    await this.assertPaidDateNotInFuture(dto.paidDate, context);
    if (dto.gateway === 'card' && !(await financeFlagOn('finCounterCard', context.tenantId))) {
      throw new NotFoundException({ code: FinanceErrors.FEATURE_DISABLED, message: 'Cannot find resource', params: { flag: 'finCounterCard' } });
    }
    if (await financeFlagOn('finCounterMethods', context.tenantId)) {
      await this.gatewayConfigService.assertCounterMethodAllowed(schoolId, dto.gateway, context);
    }
    await this.assertCounterDiscountsAllowed(schoolId, dto, context);

    // Before the bill is checked: a payment sent again may have paid it off.
    const send = await this.findSameSend(schoolId, manualPaymentSendHash(dto, context.userId), context);
    if (send.first) return this.answerWithFirst(schoolId, send.first, dto, context);

    if (dto.applications) {
      return this.recordMultiTargetManualPayment(schoolId, dto, dto.applications, context, send);
    }

    // Schema superRefine guarantees exactly-one-of; defensive re-check so a
    // bypassing caller can't fall through with neither shape.
    const dtoInvoiceId = dto.invoiceId;
    if (!dtoInvoiceId) {
      throw new BadRequestException(
        `recordManualPayment requires exactly one of 'invoiceId' or 'applications'.`,
      );
    }

    // 2. Validate invoice
    const invoice = await this.invoicesService.getEntity(schoolId, dtoInvoiceId, context);

    if (invoice.status === 'paid') {
      throw new BadRequestException({ code: FinanceErrors.INVOICE_ALREADY_PAID, message: 'Invoice is already fully paid' });
    }
    if (invoice.status === 'cancelled' || invoice.status === 'written_off') {
      throw new BadRequestException({ code: FinanceErrors.INVOICE_CANCELLED, message: `Cannot pay a ${invoice.status} invoice` });
    }

    // 2a. Sprint C2.T2 — payment currency must match invoice currency.
    // If the DTO declares a currency, it must match the invoice's; if it
    // doesn't declare one, we inherit from the invoice (the invariant
    // source of truth — invoice currency was set from
    // WorkspaceSettings.regional.defaultCurrency at create time).
    if (dto.currency && dto.currency !== invoice.currency) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_CURRENCY_MISMATCH,
        message: `Payment currency (${dto.currency}) does not match invoice currency (${invoice.currency})`,
        params: { paymentCurrency: dto.currency, invoiceCurrency: invoice.currency },
      });
    }

    // #1484 — the discount comes off first; the money then pays what is left.
    const discountPlan = this.planDiscount(invoice, dto, context, new Date().toISOString());
    const invoiceDue = this.dueAfterDiscount(invoice, discountPlan);

    // 2b. Pilot PD.2.3 — fetch the BillingAccount NOW (before the
    // PAYMENT_EXCEEDS_ALLOCATABLE check) so we can compute the
    // allocatable cap = invoice.amountDue + openingBalanceRemaining.
    // We re-use the same `account` further down for the
    // TransactWriteItems composite write (no second GetItem needed).
    const accountKey = EntityKeyBuilder.billingAccount(schoolId, invoice.studentId);
    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client,
      context.tenantId,
      accountKey,
    );
    if (!account) {
      throw new NotFoundException({
        code: FinanceErrors.ACCOUNT_NOT_FOUND,
        message: `Billing account for student ${invoice.studentId} at school ${schoolId} not found`,
      });
    }

    // 2c. Pilot PD.2.3 — allocation planning.
    //   toInvoice  = min(payment, invoice.amountDue)
    //   toOpening  = min(payment − toInvoice, openingBalance − openingBalanceSettled)
    //   leftover   = payment − toInvoice − toOpening  → MUST be 0
    //                else PAYMENT_EXCEEDS_ALLOCATABLE
    // Invoice settlement ALWAYS precedes opening-balance settlement
    // (older debt first; codified ledger ordering contract per
    // sprint-plan §PD.2.3).
    const openingTotal = account.openingBalance ?? 0;
    const openingSettled = account.openingBalanceSettled ?? 0;
    // FIN-3.12 — in paisa.
    const openingRemaining = Math.max(0, subMoney(openingTotal, openingSettled));

    // FIN-3.11 — allocation in paisa, so a leftover of 1e-14 never refuses a payment.
    const toInvoice = Math.min(dto.amount, round2(invoiceDue));
    const toOpening = Math.min(subMoney(dto.amount, toInvoice), round2(openingRemaining));
    const leftover = subMoney(subMoney(dto.amount, toInvoice), toOpening);

    // A single-invoice payment always pays its invoice; a discount that
    // clears it leaves the money nowhere to go but the previous balance.
    if (discountPlan && cmpMoney(toInvoice, 0) <= 0) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message:
          `The discount clears invoice ${invoice.invoiceNumber}. Send it as 'applications' with this invoice at 0 `
          + `and the money on the previous dues.`,
        params: { invoiceId: invoice.invoiceId },
      });
    }

    if (leftover > 0) {
      // Plan §PD.2.3 case 5: overpayment beyond invoice + opening is
      // rejected outright. The credit-memo flow doesn't exist in V1;
      // see runbook PD.4.1 for the operator workaround (issue a $0
      // adjustment invoice OR record two smaller payments).
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_EXCEEDS_ALLOCATABLE,
        message:
          `Payment amount (${dto.amount}) exceeds total allocatable `
          + `(invoice due ${invoiceDue} + opening remaining ${openingRemaining}). `
          + `Reduce the payment to at most ${addMoney(invoiceDue, openingRemaining)}.`,
        params: {
          amount: dto.amount,
          invoiceDue,
          openingRemaining,
          allocatable: addMoney(invoiceDue, openingRemaining),
        },
      });
    }

    // Build the per-target allocation breakdown. Invoice entry FIRST
    // (ledger ordering); opening entry OPTIONAL (only when toOpening > 0).
    const applications: PaymentApplication[] = [];
    if (toInvoice > 0) {
      applications.push({ targetType: 'invoice', invoiceId: dtoInvoiceId, amount: toInvoice });
    }
    if (toOpening > 0) {
      applications.push({ targetType: 'opening_balance', amount: toOpening });
    }
    // Pilot PD.2 Phase C CORR-2 fix — explicit empty-applications guard.
    // Pre-Phase-C the comment claimed "an invoice-only payment ALWAYS
    // has toInvoice > 0 because the invoice status checks above prevent
    // paying a paid/cancelled/written-off invoice" — true today, but a
    // future code path that lifts the status check could make this
    // empty. The composite-ledger helper would then throw a generic
    // runtime Error; this guard surfaces an early 400 instead.
    if (applications.length === 0) {
      throw new BadRequestException({
        code: FinanceErrors.NO_ALLOCATABLE_TARGETS,
        message:
          `Payment amount ${dto.amount} produced no allocatable targets `
          + `(invoice.amountDue=${invoice.amountDue}, openingRemaining=${openingRemaining}). `
          + 'This usually means amount=0 or an upstream validation gap.',
      });
    }

    // Pilot PD.2 Phase C CONC-7 fix — chronology guard. The operator
    // can supply `dto.paidDate` (manual back-dating for late-recorded
    // cash payments). When the account has an opening-balance snapshot
    // with an explicit `openingBalanceAsOf`, the payment's paidDate
    // must NOT predate the opening-balance effective date — otherwise
    // the ledger reads "payment received BEFORE the carry-forward
    // existed" which is incoherent for reconciliation.
    if (
      account.openingBalanceAsOf
      && dto.paidDate
      && dto.paidDate < account.openingBalanceAsOf
    ) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF,
        message:
          `Payment paidDate (${dto.paidDate}) is earlier than the account's `
          + `opening-balance effective date (${account.openingBalanceAsOf}). `
          + `A payment cannot be recorded BEFORE the carry-forward it would settle. `
          + `Adjust paidDate to ≥ ${account.openingBalanceAsOf}.`,
        params: {
          paidDate: dto.paidDate,
          openingBalanceAsOf: account.openingBalanceAsOf,
        },
      });
    }

    // 3. Create payment entity.
    // Sprint A.2: denormalize gradeLevel + resolution status from the
    // parent invoice. Snapshot semantics — never updated on promotion,
    // mirrors InvoiceEntity.gradeLevel.
    // Pilot PD.2.3: also pass `applications` for the per-target breakdown.
    const paymentEntity = createPaymentEntity(
      context.tenantId,
      schoolId,
      {
        invoiceId: dtoInvoiceId,
        studentAccountId: invoice.studentAccountId,
        studentId: invoice.studentId,
        amount: dto.amount,
        currency: invoice.currency,
        gateway: dto.gateway,
        paidBy: context.userId,
        idempotencyKey: dto.idempotencyKey,
        gradeLevel: invoice.gradeLevel,
        gradeLevelResolutionStatus: invoice.gradeLevelResolutionStatus,
        applications,
        ...(chequePending ? { clearance: 'pending' as const } : {}),
      },
      context.userId,
    );

    // 4. Complete the payment immediately (manual payments)
    const now = new Date().toISOString();
    paymentEntity.status = 'completed';
    paymentEntity.paidAt = dto.paidDate || now;
    paymentEntity.gsi1sk = GSIKeyBuilder.entitySort('PAYMENT', `completed#${paymentEntity.paidAt}`);
    // Sprint A.5 Codex P2 — re-key gsi14sk to PAYMENT#{paidAt} so the
    // GSI14 list-by-grade ordering reflects the actual processed
    // (paid) time, not the creation time. For late-entered manual
    // receipts the operator-supplied `paidDate` is honored. Sparse:
    // only re-key when this payment carries a gradeLevel snapshot.
    if (paymentEntity.gradeLevel) {
      paymentEntity.gsi14sk = GSIKeyBuilder.entitySort('PAYMENT', paymentEntity.paidAt);
    }

    // 5. Generate receipt number
    paymentEntity.receiptNumber = await this.sequenceService.nextReceiptNumber(
      client,
      context.tenantId,
      schoolId,
      undefined,
      await schoolToday(this.identityClient, context),
    );
    paymentEntity.gsi3pk = GSIKeyBuilder.invoiceLookup(context.tenantId, schoolId);
    paymentEntity.gsi3sk = GSIKeyBuilder.receiptNumber(paymentEntity.receiptNumber);

    if (dto.referenceNumber) {
      paymentEntity.gatewayTransactionId = dto.referenceNumber;
    }
    if (dto.notes) {
      paymentEntity.metadata = { ...paymentEntity.metadata, notes: dto.notes };
    }
    if (dto.payerName) {
      paymentEntity.metadata = { ...paymentEntity.metadata, payerName: dto.payerName };
    }
    if (dto.paidWith) {
      paymentEntity.metadata = { ...paymentEntity.metadata, paidWith: dto.paidWith };
    }
    this.bindDiscountsToPayment(paymentEntity, discountPlan ? [discountPlan] : []);

    // 6. Sprint C2.B.T4 — atomic write of payment + invoice + ledger(s) + account.
    // Pilot PD.2.3 extends this to support N ledger entries (1 per
    // PaymentApplication) via `buildCompositeLedgerTransactItems`, plus
    // an `openingBalanceSettled` increment on the account Update when
    // `toOpening > 0`. (Original BUG-F3 closure invariants preserved:
    // any failure rolls ALL writes back; receipt-number advance is fine.)
    const tableName = this.dynamoDBClient.getTableName();
    const applyItem = this.invoicesService.buildApplyPaymentTransactItem(
      invoice,
      toInvoice, // Only the invoice-allocated portion lands on the invoice
      context,
      ...(discountPlan ? [discountPlan] : []),
    );

    // Pilot PD.2.3 — one ledger Put per application, ordered (invoice
    // FIRST, opening LAST). Per-entry description names the target so
    // operators can read the ledger without joining back to the
    // payment row.
    const composite = await this.studentAccountsService.buildCompositeLedgerTransactItems(
      account,
      [
        ...(discountPlan ? [this.discountLedgerInput(paymentEntity, invoice, discountPlan, context)] : []),
        ...applications.map(app => ({
          entryType: 'payment' as const,
          referenceId: paymentEntity.paymentId,
          description:
            app.targetType === 'invoice'
              ? `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · invoice ${invoice.invoiceNumber}`
              : `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · previous dues`,
          debit: 0,
          credit: app.amount,
        })),
      ],
      context,
    );

    // Pilot PD.2.3 — when this payment settles part of the opening
    // balance, the account Update must ALSO bump
    // `openingBalanceSettled` (used by PD.1.6 mapper to compute
    // `openingBalanceRemaining = openingBalance − openingBalanceSettled`).
    // Append the SET fragment to the account Update that
    // buildCompositeLedgerTransactItems produced (last item in the
    // returned items array).
    if (toOpening > 0) {
      const accountUpdateItem: any = composite.items[composite.items.length - 1];
      addOpeningSettlement(accountUpdateItem.Update, account, toOpening);
    }

    // LILI-BUG #501 — idempotency sentinel, appended LAST so its index in
    // CancellationReasons[] is deterministic. Its conditional Put is what
    // makes the duplicate guarantee atomic: the read-then-write pre-check at
    // the top of this method cannot see a concurrent retry that has not
    // committed yet.
    const sentinelItems = dto.idempotencyKey
      ? [{
          Put: {
            TableName: tableName,
            Item: createPaymentIdempotencySentinel(
              context.tenantId,
              schoolId,
              dto.idempotencyKey,
              paymentEntity.paymentId,
              context.userId,
              manualPaymentRequestHash(dto),
            ),
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        }]
      : [];

    const discountAuditItems = discountPlan
      ? [this.discountAuditPut(schoolId, paymentEntity, [{ invoice, plan: discountPlan, newAmountDue: applyItem.newAmountDue }], context)]
      : [];
    if (discountPlan) {
      this.assertVoidFits({
        moneyInvoices: 1,
        discountOnlyInvoices: 0,
        discountedInvoices: 1,
        openingLegs: toOpening > 0 ? 1 : 0,
        accounts: 1,
      });
    }

    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Put: {
            TableName: tableName,
            Item: paymentEntity,
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        },
        applyItem.item,
        ...composite.items,
        buildAuditPut(tableName, context.tenantId, {
          action: 'payment.recorded',
          subjectType: 'PAYMENT',
          subjectId: paymentEntity.paymentId,
          schoolId,
          studentId: invoice.studentId,
          amount: dto.amount,
          refs: {
            invoiceIds: [invoice.invoiceId],
            receiptNumber: paymentEntity.receiptNumber ?? undefined,
            ledgerEntryIds: composite.ledgerEntries.map(le => le.entryId),
          },
          after: {
            gateway: dto.gateway,
            applications: applications.map(a => ({ targetType: a.targetType, amount: a.amount })),
          },
        }, context),
        ...discountAuditItems,
        this.sendRecordPut(schoolId, send, paymentEntity.paymentId, context),
        ...sentinelItems,
      ]);
    } catch (err: any) {
      // TransactionCanceledException carries CancellationReasons[] in the
      // SDK error; surface a 409 + the per-op reason so the operator can
      // tell whether it was a version drift, a status drift, or worse.
      // Pilot PD.2.3 — labels grow dynamically with the composite ledger
      // count (1 ledger Put per application + 1 account Update).
      const errorName = err?.name ?? '';
      if (errorName === 'TransactionCanceledException') {
        const reasons = (err?.CancellationReasons as { Code?: string; Message?: string }[] | undefined) ?? [];
        const ledgerLabels = [
          ...(discountPlan ? ['ledger_put_discount'] : []),
          ...applications.map((app, i) => `ledger_put_${i}_${app.targetType}`),
        ];
        const labels = ['payment_put', 'invoice_apply', ...ledgerLabels, 'account_update', 'audit_put'];
        if (discountAuditItems.length > 0) labels.push('discount_audit_put');
        labels.push('payment_send');
        if (sentinelItems.length > 0) labels.push('idempotency_sentinel');

        const replayed = await this.replayOnSentinelConflict(
          schoolId, dto.idempotencyKey, labels, reasons, context, manualPaymentRequestHash(dto),
        );
        if (replayed) return replayed;
        const { first } = await this.findSameSend(schoolId, send.hash, context);
        if (first) return this.answerWithFirst(schoolId, first, dto, context);

        const detail = reasons.map((r, i) => `${labels[i] ?? `op_${i}`}=${r?.Code ?? 'OK'}`).join(', ');
        this.logger.warn({
          action: 'payment.manual_transaction_cancelled',
          schoolId,
          invoiceId: dtoInvoiceId,
          paymentId: paymentEntity.paymentId,
          applications: applications.map(a => a.targetType),
          detail,
        });
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: `Payment write rolled back due to concurrent modification. Reasons: ${detail}. Please retry.`,
        });
      }
      throw err;
    }

    this.logger.log({
      action: 'payment.manual_recorded',
      schoolId,
      invoiceId: dtoInvoiceId,
      paymentId: paymentEntity.paymentId,
      gateway: dto.gateway,
      amount: dto.amount,
      receiptNumber: paymentEntity.receiptNumber,
      // PD.2.3 — emit allocation breakdown for ops visibility.
      applications: applications.map(a => ({ targetType: a.targetType, amount: a.amount })),
      ledgerEntryIds: composite.ledgerEntries.map(le => le.entryId),
    });

    // 7. Publish event AFTER the transaction commits. EventBridge isn't
    // transactional with DDB; fire-and-forget the post-commit signal.
    this.eventsService.publishPaymentCompleted(
      context.tenantId,
      schoolId,
      paymentEntity.paymentId,
      dtoInvoiceId,
      dto.amount,
      dto.gateway,
    ).catch(err => this.logger.error(`Failed to publish PaymentCompleted: ${err.message}`));

    return { ...paymentEntityToDto(paymentEntity), invoiceAmountDue: applyItem.newAmountDue };
  }

  /**
   * A manual payment spread over an explicit list of targets: invoices,
   * students' previous (opening) balances, or both. One cheque can settle
   * several siblings' invoices and what each of them owed from before, in
   * ONE TransactWriteItems.
   *
   * Transact composition (item order is the CancellationReasons contract):
   *   [0]              payment Put (attribute_not_exists)
   *   [1..N]           invoice apply Update per invoice, in canonical plan
   *                    order (dueDate asc, invoiceNumber asc)
   *   [N+1..]          per affected ACCOUNT (invoice students first, in plan
   *                    order, then students paying only a previous balance):
   *                    one ledger Put per invoice of that student, one more
   *                    when the student's previous balance is paid, then
   *                    that account's single version-conditioned Update. The
   *                    Update also raises `openingBalanceSettled`, guarded
   *                    exactly as the single-invoice path guards it.
   *   last             idempotency sentinel Put, when a key was supplied
   *
   * Ceiling: 20 entries over at most 20 accounts is 1 + 20 + 20 + 20 + 1 = 62
   * items, under DynamoDB's 100; asserted defensively anyway.
   *
   * How the stored row is shaped (the response schema's matrix):
   *   - exactly one invoice, and no previous-balance entry for another
   *     student: `invoiceId`, `studentId`, `studentAccountId` and the grade
   *     snapshot are that invoice's, as on a single-invoice payment.
   *   - one invoice plus a sibling's previous balance (#531): all three null,
   *     like several invoices; every leg names its student and a refund is
   *     refused (void it).
   *   - no invoice, one previous balance: `invoiceId` null; `studentId` and
   *     `studentAccountId` are that student's.
   *   - anything else: all three null.
   */
  private async recordMultiTargetManualPayment(
    schoolId: string,
    dto: RecordManualPaymentDto,
    applicationsInput: NonNullable<RecordManualPaymentDto['applications']>,
    context: RequestContext,
    send: SameSend,
  ): Promise<Payment> {
    type Input = (typeof applicationsInput)[number];
    const invoiceInputs = applicationsInput.filter(
      (a): a is Extract<Input, { invoiceId: string }> => 'invoiceId' in a,
    );
    const openingInputs = applicationsInput.filter(
      (a): a is Extract<Input, { studentId: string }> => 'studentId' in a,
    );

    // Defense-in-depth behind the request schema. A lone invoice here would
    // store null scalar ids on what every reader treats as a single-invoice
    // payment; two entries for one student would double-count the counter.
    if (invoiceInputs.length < 2 && openingInputs.length === 0) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message:
          "applications[] needs at least two invoices, or a previous-balance entry; "
          + "use 'invoiceId' to pay a single invoice",
      });
    }
    if (new Set(openingInputs.map(o => o.studentId)).size !== openingInputs.length) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: 'applications[] may carry at most one previous-balance entry per student',
      });
    }
    const tooSmall = openingInputs.find(o => round2(o.amount) <= 0);
    if (tooSmall) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: `A previous-balance amount (${tooSmall.amount}) is below the smallest unit of the currency`,
      });
    }
    if (openingInputs.length > 0 && !dto.idempotencyKey) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: 'idempotencyKey is required when a payment settles previous dues',
      });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // 1. Fetch every target invoice. getEntity is school-scoped, so a
    // wrong-school target 404s here — the "same school" rule for free.
    const invoiceEntities = await Promise.all(
      invoiceInputs.map(app => this.invoicesService.getEntity(schoolId, app.invoiceId, context)),
    );
    const invoiceById = new Map(invoiceEntities.map(inv => [inv.invoiceId, inv]));

    // 2. Per-target status validation (same codes as the single path).
    for (const invoice of invoiceEntities) {
      if (invoice.status === 'paid') {
        throw new BadRequestException({
          code: FinanceErrors.INVOICE_ALREADY_PAID,
          message: `Invoice ${invoice.invoiceNumber} is already fully paid`,
        });
      }
      if (invoice.status === 'cancelled' || invoice.status === 'written_off') {
        throw new BadRequestException({
          code: FinanceErrors.INVOICE_CANCELLED,
          message: `Cannot pay a ${invoice.status} invoice (${invoice.invoiceNumber})`,
        });
      }
    }

    // #1484 — each invoice's discounts come off first; its money then pays
    // what is left. An entry paying 0 only carries a discount.
    const planAt = new Date().toISOString();
    const discountPlanById = new Map<string, CounterDiscountPlan>();
    for (const app of invoiceInputs) {
      const plan = this.planDiscount(invoiceById.get(app.invoiceId)!, app, context, planAt);
      if (plan) discountPlanById.set(app.invoiceId, plan);
    }
    const dueOf = (invoice: InvoiceEntity) => this.dueAfterDiscount(invoice, discountPlanById.get(invoice.invoiceId));
    const moneyInputs = invoiceInputs.filter(app => cmpMoney(app.amount, 0) > 0);
    const zeroWithoutDiscount = invoiceInputs.find(app => cmpMoney(app.amount, 0) <= 0 && !discountPlanById.has(app.invoiceId));
    if (zeroWithoutDiscount) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: 'An invoice entry may pay 0 only when it carries a discount.',
        params: { invoiceId: zeroWithoutDiscount.invoiceId },
      });
    }

    // 3. Currency coherence: every target must share ONE currency, and a
    // caller-declared currency must match it (Sprint C2.T2 rule, widened).
    const currencies = [...new Set(invoiceEntities.map(inv => inv.currency))];
    if (currencies.length > 1) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_CURRENCY_MISMATCH,
        message: `Target invoices carry mixed currencies (${currencies.join(', ')}); a payment settles one currency.`,
        params: { currencies },
      });
    }
    const currency = invoiceEntities.length > 0
      ? invoiceEntities[0].currency
      : await this.resolveCurrencyWithoutInvoice(context);
    if (dto.currency && dto.currency !== currency) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_CURRENCY_MISMATCH,
        message: invoiceEntities.length > 0
          ? `Payment currency (${dto.currency}) does not match invoice currency (${currency})`
          : `Payment currency (${dto.currency}) does not match the school's currency (${currency})`,
        params: invoiceEntities.length > 0
          ? { paymentCurrency: dto.currency, invoiceCurrency: currency }
          : { paymentCurrency: dto.currency, schoolCurrency: currency },
      });
    }

    // 4. amountDue coherence — a requested allocation above the CURRENT
    // amountDue means the operator acted on a stale view (a concurrent
    // payment landed): 409, not 400, so the client re-fetches and retries.
    for (const app of invoiceInputs) {
      const invoice = invoiceById.get(app.invoiceId)!;
      const due = dueOf(invoice);
      if (app.amount - due > 0.01) {
        throw new ConflictException({
          code: FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE,
          message:
            `Allocation (${app.amount}) for invoice ${invoice.invoiceNumber} exceeds its `
            + `current amount due (${due}). The invoice changed since it was `
            + `loaded — refresh and retry.`,
          params: {
            invoiceId: invoice.invoiceId,
            invoiceNumber: invoice.invoiceNumber,
            allocated: app.amount,
            amountDue: due,
          },
        });
      }
    }

    // 5. The entries must account for the whole payment: there is no credit
    // on account, so money with nowhere to go is refused.
    const toInvoices = round2(invoiceInputs.reduce((s, a) => s + a.amount, 0));
    const toPreviousBalances = round2(openingInputs.reduce((s, a) => s + a.amount, 0));
    const allocated = round2(toInvoices + toPreviousBalances);
    // Compared in whole paisa: these are amounts an operator entered, so a
    // one-paisa difference is money attributed to nothing, not float noise.
    if (Math.round(allocated * 100) !== Math.round(dto.amount * 100)) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_EXCEEDS_ALLOCATABLE,
        message:
          `Payment amount (${dto.amount}) must equal the total of its applications (${allocated}). `
          + `Adjust the amount or the applications so they match.`,
        params: { amount: dto.amount, allocatable: allocated },
      });
    }

    // Canonical invoice plan via the planner (explicit strategy): emits
    // entries in dueDate-asc / invoiceNumber-asc order regardless of caller
    // order.
    const moneyIds = new Set(moneyInputs.map(app => app.invoiceId));
    const plan = moneyInputs.length > 0
      ? planPaymentAllocation(
          toInvoices,
          invoiceEntities.filter(inv => moneyIds.has(inv.invoiceId)).map(inv => ({
            invoiceId: inv.invoiceId,
            invoiceNumber: inv.invoiceNumber,
            studentAccountId: inv.studentAccountId,
            amountDue: dueOf(inv),
            dueDate: inv.dueDate,
          })),
          'explicit',
          moneyInputs.map(app => ({ invoiceId: app.invoiceId, amount: app.amount })),
        )
      : [];
    const orderedInvoices = plan.map(p => invoiceById.get(p.invoiceId)!);
    const discountOnlyInvoices = invoiceInputs
      .filter(app => !moneyIds.has(app.invoiceId))
      .map(app => invoiceById.get(app.invoiceId)!);

    // #531 — a one-invoice payment is stored as that student's payment when
    // every previous-balance leg is that student's. With a sibling's leg it is
    // a multi-leg payment: no single invoice, student or account, each leg
    // naming its student.
    const soleInvoice = orderedInvoices.length === 1 && openingInputs.every(o => o.studentId === orderedInvoices[0].studentId)
      ? orderedInvoices[0]
      : null;

    // 6. Billing accounts — one per DISTINCT student: invoice students in
    // first-appearance order of the plan, then students paying only a
    // previous balance (this fixes the per-account grouping order in the
    // transaction and in the cancellation labels).
    const orderedStudentIds = [
      ...new Set([
        ...orderedInvoices.map(inv => inv.studentId),
        ...discountOnlyInvoices.map(inv => inv.studentId),
        ...openingInputs.map(o => o.studentId),
      ]),
    ];
    const accounts = await Promise.all(
      orderedStudentIds.map(studentId =>
        this.dynamoDBClient.getItem<BillingAccountEntity>(
          client,
          context.tenantId,
          EntityKeyBuilder.billingAccount(schoolId, studentId),
        ),
      ),
    );
    const accountByStudentId = new Map<string, BillingAccountEntity>();
    for (const [i, studentId] of orderedStudentIds.entries()) {
      const account = accounts[i];
      if (!account) {
        throw new NotFoundException({
          code: FinanceErrors.ACCOUNT_NOT_FOUND,
          message: `Billing account for student ${studentId} at school ${schoolId} not found`,
        });
      }
      accountByStudentId.set(studentId, account);
    }

    // 6a. A previous-balance entry cannot exceed what is left of it. Compared
    // in whole paisa: the write's own guard is exact, so a tolerance here
    // would admit a request that can never commit.
    const openingAmountByStudentId = new Map(openingInputs.map(o => [o.studentId, round2(o.amount)]));
    for (const [studentId, amount] of openingAmountByStudentId) {
      const account = accountByStudentId.get(studentId)!;
      const openingRemaining = Math.max(0, subMoney(account.openingBalance ?? 0, account.openingBalanceSettled ?? 0));
      if (cmpMoney(amount, openingRemaining) > 0) {
        throw new BadRequestException({
          code: FinanceErrors.PAYMENT_EXCEEDS_ALLOCATABLE,
          message:
            `Previous-balance amount (${amount}) for ${account.studentName || `student ${studentId}`} `
            + `exceeds what remains of it (${openingRemaining}). Reduce it to at most ${openingRemaining}.`,
          params: { studentId, amount, openingRemaining, allocatable: openingRemaining },
        });
      }
    }

    // 7. Chronology guard per affected account (CONC-7, per-account): a
    // back-dated paidDate must not predate ANY affected account's
    // opening-balance effective date. 409 naming the violating account.
    if (dto.paidDate) {
      for (const account of accountByStudentId.values()) {
        if (account.openingBalanceAsOf && dto.paidDate < account.openingBalanceAsOf) {
          throw new ConflictException({
            code: FinanceErrors.PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF,
            message:
              `Payment paidDate (${dto.paidDate}) is earlier than the opening-balance `
              + `effective date (${account.openingBalanceAsOf}) of student ${account.studentId}'s `
              + `account (${account.accountId}). Adjust paidDate to ≥ ${account.openingBalanceAsOf}.`,
            params: {
              paidDate: dto.paidDate,
              openingBalanceAsOf: account.openingBalanceAsOf,
              accountId: account.accountId,
              studentId: account.studentId,
            },
          });
        }
      }
    }

    // 8. Payment entity. Invoices first, then previous balances in account
    // order; each previous-balance leg names whose it is.
    const openingLegs = orderedStudentIds
      .filter(studentId => openingAmountByStudentId.has(studentId))
      .map(studentId => ({
        targetType: 'opening_balance' as const,
        studentId,
        amount: openingAmountByStudentId.get(studentId)!,
      }));
    const applications: PaymentApplication[] = [...plan, ...openingLegs];
    const soleOpeningAccount = orderedInvoices.length === 0 && openingLegs.length === 1
      ? accountByStudentId.get(openingLegs[0].studentId)!
      : null;
    // Same snapshot an invoice takes at issue: the student's grade now, so the
    // payment lists under that grade. Best effort; unresolved when unknown.
    const soleOpeningGrade = soleOpeningAccount
      ? await this.snapshotGradeWithin(soleOpeningAccount.studentId, schoolId, context)
      : undefined;

    const chequePending = dto.gateway === 'cheque' && (await financeFlagOn('finCheques', context.tenantId));

    const paymentEntity = createPaymentEntity(
      context.tenantId,
      schoolId,
      {
        invoiceId: soleInvoice?.invoiceId ?? null,
        studentAccountId: soleInvoice?.studentAccountId ?? soleOpeningAccount?.accountId ?? null,
        studentId: soleInvoice?.studentId ?? soleOpeningAccount?.studentId ?? null,
        familyId: dto.familyId,
        amount: dto.amount,
        currency,
        gateway: dto.gateway,
        paidBy: context.userId,
        idempotencyKey: dto.idempotencyKey,
        gradeLevel: soleInvoice?.gradeLevel ?? soleOpeningGrade,
        gradeLevelResolutionStatus: soleInvoice
          ? soleInvoice.gradeLevelResolutionStatus
          : soleOpeningAccount
            ? (soleOpeningGrade ? 'resolved' : 'unresolved')
            : undefined,
        applications,
        ...(chequePending ? { clearance: 'pending' as const } : {}),
      },
      context.userId,
    );

    const now = new Date().toISOString();
    paymentEntity.status = 'completed';
    paymentEntity.paidAt = dto.paidDate || now;
    paymentEntity.gsi1sk = GSIKeyBuilder.entitySort('PAYMENT', `completed#${paymentEntity.paidAt}`);
    if (paymentEntity.gradeLevel) {
      paymentEntity.gsi14sk = GSIKeyBuilder.entitySort('PAYMENT', paymentEntity.paidAt);
    }
    paymentEntity.receiptNumber = await this.sequenceService.nextReceiptNumber(
      client,
      context.tenantId,
      schoolId,
      undefined,
      await schoolToday(this.identityClient, context),
    );
    paymentEntity.gsi3pk = GSIKeyBuilder.invoiceLookup(context.tenantId, schoolId);
    paymentEntity.gsi3sk = GSIKeyBuilder.receiptNumber(paymentEntity.receiptNumber);
    if (dto.referenceNumber) {
      paymentEntity.gatewayTransactionId = dto.referenceNumber;
    }
    if (dto.notes) {
      paymentEntity.metadata = { ...paymentEntity.metadata, notes: dto.notes };
    }
    if (dto.payerName) {
      paymentEntity.metadata = { ...paymentEntity.metadata, payerName: dto.payerName };
    }
    if (dto.paidWith) {
      paymentEntity.metadata = { ...paymentEntity.metadata, paidWith: dto.paidWith };
    }
    const discountedInvoices = [...orderedInvoices, ...discountOnlyInvoices].filter(inv => discountPlanById.has(inv.invoiceId));
    this.bindDiscountsToPayment(paymentEntity, discountedInvoices.map(inv => discountPlanById.get(inv.invoiceId)!));

    // 9. One TransactWriteItems (see method header for the composition).
    const tableName = this.dynamoDBClient.getTableName();
    const transactItems: Parameters<DynamoDBClientService['transactWrite']>[1] = [
      {
        Put: {
          TableName: tableName,
          Item: paymentEntity,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
    ];
    const labels: string[] = ['payment_put'];

    const invoiceAmountsDue: { invoiceId: string; amountDue: number }[] = [];
    const discountedDue = new Map<string, number>();
    for (const [i, planEntry] of plan.entries()) {
      const invoice = orderedInvoices[i];
      const planned = discountPlanById.get(invoice.invoiceId);
      const apply = this.invoicesService.buildApplyPaymentTransactItem(
        invoice, planEntry.amount, context, ...(planned ? [planned] : []),
      );
      transactItems.push(apply.item);
      invoiceAmountsDue.push({ invoiceId: invoice.invoiceId, amountDue: apply.newAmountDue });
      discountedDue.set(invoice.invoiceId, apply.newAmountDue);
      labels.push(`invoice_apply_${i}_${invoice.invoiceNumber}`);
    }
    for (const [i, invoice] of discountOnlyInvoices.entries()) {
      const apply = this.invoicesService.buildApplyPaymentTransactItem(
        invoice, 0, context, discountPlanById.get(invoice.invoiceId),
      );
      transactItems.push(apply.item);
      invoiceAmountsDue.push({ invoiceId: invoice.invoiceId, amountDue: apply.newAmountDue });
      discountedDue.set(invoice.invoiceId, apply.newAmountDue);
      labels.push(`invoice_discount_${i}_${invoice.invoiceNumber}`);
    }

    const allLedgerEntryIds: string[] = [];
    for (const studentId of orderedStudentIds) {
      const account = accountByStudentId.get(studentId)!;
      const toOpening = openingAmountByStudentId.get(studentId) ?? 0;
      const ledgerInputs: Parameters<StudentAccountsService['buildCompositeLedgerTransactItems']>[1][number][] = [
        ...discountedInvoices
          .filter(inv => inv.studentId === studentId)
          .map(inv => this.discountLedgerInput(paymentEntity, inv, discountPlanById.get(inv.invoiceId)!, context)),
        ...plan
          .filter(p => invoiceById.get(p.invoiceId)!.studentId === studentId)
          .map(p => ({
            entryType: 'payment' as const,
            referenceId: paymentEntity.paymentId,
            description:
              `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · invoice `
              + `${invoiceById.get(p.invoiceId)!.invoiceNumber}`,
            debit: 0,
            credit: p.amount,
          })),
      ];
      if (toOpening > 0) {
        ledgerInputs.push({
          entryType: 'payment' as const,
          referenceId: paymentEntity.paymentId,
          description: `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · previous dues`,
          debit: 0,
          credit: toOpening,
        });
      }
      const composite = await this.studentAccountsService.buildCompositeLedgerTransactItems(
        account,
        ledgerInputs,
        context,
      );
      if (toOpening > 0) {
        const accountUpdateItem: any = composite.items[composite.items.length - 1];
        addOpeningSettlement(accountUpdateItem.Update, account, toOpening);
      }
      transactItems.push(...composite.items);
      ledgerInputs.forEach((_, k) => labels.push(`ledger_put_${studentId}_${k}`));
      labels.push(`account_update_${studentId}`);
      allLedgerEntryIds.push(...composite.ledgerEntries.map(le => le.entryId));
    }

    // FIN-4.2 — one audit row per student the payment touches, so each
    // student's audit feed (GSI2) shows its share. Same transaction.
    for (const studentId of orderedStudentIds) {
      const studentInvoices = plan.filter(p => invoiceById.get(p.invoiceId)!.studentId === studentId);
      const toOpening = openingAmountByStudentId.get(studentId) ?? 0;
      transactItems.push(buildAuditPut(tableName, context.tenantId, {
        action: 'payment.recorded',
        subjectType: 'PAYMENT',
        subjectId: paymentEntity.paymentId,
        schoolId,
        studentId,
        amount: addMoney(...studentInvoices.map(p => p.amount), toOpening),
        refs: {
          invoiceIds: studentInvoices.map(p => p.invoiceId),
          receiptNumber: paymentEntity.receiptNumber ?? undefined,
          familyId: dto.familyId,
        },
        after: {
          gateway: dto.gateway,
          paymentAmount: dto.amount,
          ...(toOpening > 0 ? { toOpeningBalance: toOpening } : {}),
        },
      }, context));
      labels.push(`audit_put_${studentId}`);
    }

    if (discountedInvoices.length > 0) {
      transactItems.push(this.discountAuditPut(
        schoolId,
        paymentEntity,
        discountedInvoices.map(inv => ({
          invoice: inv,
          plan: discountPlanById.get(inv.invoiceId)!,
          newAmountDue: discountedDue.get(inv.invoiceId)!,
        })),
        context,
      ));
      labels.push('discount_audit_put');
      this.assertVoidFits({
        moneyInvoices: orderedInvoices.length,
        discountOnlyInvoices: discountOnlyInvoices.length,
        discountedInvoices: discountedInvoices.length,
        openingLegs: openingLegs.length,
        accounts: orderedStudentIds.length,
      });
    }

    transactItems.push(this.sendRecordPut(schoolId, send, paymentEntity.paymentId, context));
    labels.push('payment_send');

    // LILI-BUG #501 — idempotency sentinel, LAST item (see the single-target
    // path for the rationale).
    if (dto.idempotencyKey) {
      transactItems.push({
        Put: {
          TableName: tableName,
          Item: createPaymentIdempotencySentinel(
            context.tenantId,
            schoolId,
            dto.idempotencyKey,
            paymentEntity.paymentId,
            context.userId,
            manualPaymentRequestHash(dto),
          ),
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
      labels.push('idempotency_sentinel');
    }

    // DDB hard ceiling — the schema's cap of 20 entries keeps us ≤ 63; assert
    // anyway so a future widening can't silently split the atomicity guarantee.
    this.assertTransactItemLimit(transactItems.length, 'This payment');

    try {
      await this.dynamoDBClient.transactWrite(client, transactItems);
    } catch (err: any) {
      if ((err?.name ?? '') === 'TransactionCanceledException') {
        const reasons = (err?.CancellationReasons as { Code?: string; Message?: string }[] | undefined) ?? [];

        const replayed = await this.replayOnSentinelConflict(
          schoolId, dto.idempotencyKey, labels, reasons, context, manualPaymentRequestHash(dto),
        );
        if (replayed) return replayed;
        const { first } = await this.findSameSend(schoolId, send.hash, context);
        if (first) return this.answerWithFirst(schoolId, first, dto, context);

        const detail = reasons.map((r, i) => `${labels[i] ?? `op_${i}`}=${r?.Code ?? 'OK'}`).join(', ');
        this.logger.warn({
          action: 'payment.multi_target_transaction_cancelled',
          schoolId,
          paymentId: paymentEntity.paymentId,
          familyId: dto.familyId,
          targets: plan.map(p => p.invoiceId),
          previousBalanceStudents: openingLegs.map(l => l.studentId),
          detail,
        });
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: `Payment write rolled back due to concurrent modification. Reasons: ${detail}. Please retry.`,
        });
      }
      throw err;
    }

    this.logger.log({
      action: 'payment.manual_recorded',
      schoolId,
      multiTarget: true,
      familyId: dto.familyId,
      paymentId: paymentEntity.paymentId,
      gateway: dto.gateway,
      amount: dto.amount,
      receiptNumber: paymentEntity.receiptNumber,
      applications: plan.map(p => ({ invoiceId: p.invoiceId, amount: p.amount })),
      previousBalances: openingLegs.map(l => ({ studentId: l.studentId, amount: l.amount })),
      accounts: orderedStudentIds,
      ledgerEntryIds: allLedgerEntryIds,
    });

    // Post-commit event. `invoiceId` is the invoice only when there is
    // exactly one; per-invoice movement is on the ledger entries.
    this.eventsService.publishPaymentCompleted(
      context.tenantId,
      schoolId,
      paymentEntity.paymentId,
      paymentEntity.invoiceId,
      dto.amount,
      dto.gateway,
    ).catch(err => this.logger.error(`Failed to publish PaymentCompleted: ${err.message}`));

    return {
      ...paymentEntityToDto(paymentEntity),
      ...(invoiceAmountsDue.length > 0 ? { invoiceAmountsDue } : {}),
      ...(invoiceAmountsDue.length === 1 ? { invoiceAmountDue: invoiceAmountsDue[0].amountDue } : {}),
    };
  }

  /**
   * The currency of a payment that names no invoice. A previous balance is
   * held in the tenant's currency, so that is the answer; an unreadable
   * setting refuses with 503.
   * Refuses rather than guesses: a payment row with a wrong currency cannot
   * be corrected afterwards.
   */
  private async resolveCurrencyWithoutInvoice(
    context: RequestContext,
  ): Promise<string> {
    return resolveTenantCurrency(this.identityClient, undefined, context);
  }

  /**
   * Resolve a payment session to its schoolId and studentId for ownership checks.
   * O(1) DynamoDB GetItem on the SESSION mapping entity.
   */
  async resolveSessionContext(
    sessionId: string,
    context: RequestContext,
  ): Promise<{ schoolId: string; studentId: string; studentIds?: string[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sessionMapping = await this.dynamoDBClient.getItem<{
      paymentId: string;
      schoolId: string;
      invoiceId: string;
      studentId?: string;
      studentIds?: string[];
    }>(client, context.tenantId, EntityKeyBuilder.paymentSession(sessionId));

    if (!sessionMapping) {
      throw new NotFoundException(`Payment session ${sessionId} not found`);
    }

    // #2366 — a several-bill session names every student its bills belong to;
    // the caller must own all of them.
    if (sessionMapping.studentIds && sessionMapping.studentIds.length > 0) {
      return { schoolId: sessionMapping.schoolId, studentId: sessionMapping.studentIds[0], studentIds: sessionMapping.studentIds };
    }

    // studentId is stored on session entity for new sessions.
    // For older sessions created before this field was added, fall back to payment entity lookup.
    if (sessionMapping.studentId) {
      return { schoolId: sessionMapping.schoolId, studentId: sessionMapping.studentId };
    }

    const paymentEntityKey = EntityKeyBuilder.payment(sessionMapping.schoolId, sessionMapping.paymentId);
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      paymentEntityKey,
    );
    // FB-4.4 — sessions only exist for gateway payments, which are always
    // single-student; a null studentId here means the session points at a
    // row it can't own-check. Fail closed.
    if (!payment || !payment.studentId) {
      throw new NotFoundException(`Payment not found for session ${sessionId}`);
    }
    return { schoolId: sessionMapping.schoolId, studentId: payment.studentId };
  }

  /**
   * Expose invoice studentId for ownership checks in the controller.
   */
  async getInvoiceForOwnershipCheck(
    schoolId: string,
    invoiceId: string,
    context: RequestContext,
  ): Promise<{ studentId: string; studentAccountId: string }> {
    const entity = await this.invoicesService.getEntity(schoolId, invoiceId, context);
    return { studentId: entity.studentId, studentAccountId: entity.studentAccountId };
  }

  async get(
    schoolId: string,
    paymentId: string,
    context: RequestContext,
  ): Promise<Payment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.payment(schoolId, paymentId);

    const entity = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!entity) throw new NotFoundException(`Payment ${paymentId} not found`);

    return paymentEntityToDto(entity);
  }

  /**
   * Round-3 B1 — payment detail + the studentIds the controller must run
   * `enforceStudentOwnership` over before releasing it (same owner
   * decision as review F3 on receipts: a multi-target family payment
   * requires ownership of ALL target students on the parent-scoped path).
   *
   *   - Multi-target (no top-level invoiceId, ≥2 invoice applications):
   *     every DISTINCT target invoice's studentId, resolved via the same
   *     BatchGetItems helper the receipt path uses.
   *   - Single-target: the payment row's own studentId. A missing/null
   *     studentId maps to `''` — an id no caller can own — so
   *     parent-scoped callers are DENIED (403) instead of the pre-fix
   *     falsy-skip that released applications[]/familyId/receiptNumber to
   *     any parent. Staff bypass lives in the identity client's role check
   *     and is unaffected by the sentinel.
   */
  async getWithOwnershipTargets(
    schoolId: string,
    paymentId: string,
    context: RequestContext,
  ): Promise<{ payment: Payment; ownershipStudentIds: string[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.payment(schoolId, paymentId);

    const entity = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!entity) throw new NotFoundException(`Payment ${paymentId} not found`);

    const [targets] = await this.resolveTargets(schoolId, [entity], context);
    const [payment] = await this.withCreatedByNames(this.toDtosWithTargets([entity], [targets]), context);
    const owners = (ids: string[]) => [...new Set([...ids, ...(targets ?? []).map(t => t.studentId)])];

    const invoiceApps = (entity.applications ?? []).filter(
      (a): a is Extract<PaymentApplication, { targetType: 'invoice' }> =>
        a.targetType === 'invoice',
    );
    if (!entity.invoiceId && invoiceApps.length >= 2) {
      const invoiceTargets = targets
        ? targets.filter((t) => t.kind === 'invoice')
        : await this.getTargetInvoiceEntities(
          schoolId,
          invoiceApps.map((a) => a.invoiceId),
          context,
        );
      // A previous-balance leg belongs to a student too, who may have no
      // invoice on this payment.
      return {
        payment,
        ownershipStudentIds: owners([...invoiceTargets.map((t) => t.studentId), ...previousBalanceStudentIds(entity)]),
      };
    }
    if (!entity.invoiceId) {
      const students = previousBalanceStudentIds(entity);
      if (students.length > 0) return { payment, ownershipStudentIds: owners(students) };
    }

    return { payment, ownershipStudentIds: owners([entity.studentId || '']) };
  }

  async listBySchool(
    schoolId: string,
    context: RequestContext,
    options: PaymentListOptions = {},
  ): Promise<PaymentListPage> {
    return this.listPayments(schoolId, undefined, context, options);
  }

  /**
   * The newest `limit` payments of one school day that kept their money. Read by
   * date from the completed rows (a refund leaves a payment's key there), so
   * older failed or pending rows cannot crowd the day out of a page.
   */
  async listKeptOnDay(
    schoolId: string,
    day: string,
    timeZone: string,
    context: RequestContext,
    limit: number,
  ): Promise<Payment[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const around = (by: number) => {
      const d = new Date(`${day}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + by);
      return d.toISOString().slice(0, 10);
    };
    const rows: PaymentEntity[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const read = await this.dynamoDBClient.queryGSI<PaymentEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), undefined, 'eq', undefined, undefined, undefined, 500, true, cursor,
        { lower: `PAYMENT#completed#${around(-1)}`, upper: `PAYMENT#completed#${around(1)}~` },
      );
      rows.push(...read.items);
      cursor = read.lastEvaluatedKey ? JSON.parse(Buffer.from(read.lastEvaluatedKey, 'base64').toString('utf8')) : undefined;
    } while (cursor);
    const newest = rows
      .filter((p) => (p.status === 'completed' || p.status === 'partially_refunded') && schoolDayOfStored(p.paidAt || p.createdAt, timeZone) === day)
      .sort((a, b) => (b.paidAt || b.createdAt).localeCompare(a.paidAt || a.createdAt))
      .slice(0, limit);
    const targets = await this.resolveTargets(schoolId, newest, context);
    return this.withCreatedByNames(this.toDtosWithTargets(newest, targets), context);
  }

  /**
   * List payments for a specific (school, gradeLevel) pair — Sprint A.4.
   *
   * Mirror of `InvoicesService.listBySchoolAndGrade`. Uses GSI14 with
   * `begins_with(gsi14sk, 'PAYMENT#')` to narrow within the shared
   * (invoice + payment) GSI namespace. Sparse — only payments whose
   * snapshot `gradeLevel` is truthy appear here.
   */
  async listBySchoolAndGrade(
    schoolId: string,
    gradeLevel: string,
    context: RequestContext,
    options: PaymentListOptions = {},
  ): Promise<PaymentListPage> {
    if (!gradeLevel || !gradeLevel.trim()) {
      throw new BadRequestException(
        `listBySchoolAndGrade requires a non-empty gradeLevel; got ${JSON.stringify(gradeLevel)}`,
      );
    }
    return this.listPayments(schoolId, gradeLevel, context, options);
  }

  /**
   * The school's payments, newest first within each status group (GSI1), or
   * one grade's (GSI14). Status and gateway filter through common-utils
   * `queryMatches`, so a filtered page holds `limit` rows rather than the
   * matches among `limit` rows read; both filter on the `status` attribute,
   * which a refund updates, not on the gsi1sk status segment, which it does
   * not. `search` reads by key:
   *   - `RCP…`: receipt-number prefix on GSI3 (`RECEIPT#{number}`);
   *   - `INV…`: the payments touching invoices with that number prefix;
   *   - otherwise a student name or number: the payments of each matching
   *     student, previous-balance and family payments included.
   */
  private async listPayments(
    schoolId: string,
    gradeLevel: string | undefined,
    context: RequestContext,
    options: PaymentListOptions,
  ): Promise<PaymentListPage> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const limit = clampLimit(options.limit ?? 50);
    const filter = paymentListFilter({ ...options, gradeLevel });
    const number = numberSearch(options.search);
    const term = number ? undefined : searchTerm(options.search);

    let page: { items: PaymentEntity[]; targets?: (PaymentTarget[] | undefined)[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean };
    if (number?.kind === 'receipt') {
      page = await queryGSIMatches<PaymentEntity>(
        this.dynamoDBClient, client, 'GSI3', GSIKeyBuilder.invoiceLookup(context.tenantId, schoolId),
        { skPrefix: GSIKeyBuilder.receiptNumber(number.prefix), ...filter.expression, ...(options.targetKind ? { match: filter.match } : {}), limit, cursor: options.cursor },
      );
    } else if (number?.kind === 'invoice') {
      page = await this.paymentsOfInvoices(schoolId, number.prefix, context, client, filter.match, limit, options.cursor);
    } else if (term) {
      const students = matchStudents(
        await searchableStudents(
          () => this.identityClient.getStudentDirectoryBySchool(schoolId, context),
          this.dynamoDBClient, client, context.tenantId, schoolId,
        ),
        term,
      );
      page = await this.paymentsOfStudents(schoolId, students, context, client, filter.match, limit, options.cursor);
    } else {
      page = await queryGSIMatches<PaymentEntity>(
        this.dynamoDBClient, client,
        gradeLevel ? 'GSI14' : 'GSI1',
        gradeLevel
          ? GSIKeyBuilder.schoolGradeScope(context.tenantId, schoolId, gradeLevel) as string
          : GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        { skPrefix: 'PAYMENT', ...filter.expression, ...(options.targetKind ? { match: filter.match } : {}), limit, cursor: options.cursor, scanIndexForward: false },
      );
    }

    const targets = page.targets ?? await this.resolveTargets(schoolId, page.items, context);
    return {
      items: await this.withCreatedByNames(this.toDtosWithTargets(page.items, targets), context),
      lastEvaluatedKey: page.lastEvaluatedKey,
      hasMore: page.hasMore,
      ...(page.partial ? { partial: true } : {}),
    };
  }

  /**
   * The payments of `studentIds` (one student, or a family's members), each
   * once, newest first by `paidAt` then paymentId, with the list's status,
   * gateway and grade filters. Pages of `limit` (default 10, at most 50); the
   * cursor is the last row's (paidAt, paymentId). Items are mapped as the
   * list maps them, targets included.
   */
  async listByStudents(
    schoolId: string,
    studentIds: readonly string[],
    context: RequestContext,
    options: { status?: string; gateway?: string; gradeLevel?: string; targetKind?: PaymentTargetKind; limit?: number; cursor?: string } = {},
  ): Promise<PaymentListPage> {
    const after = decodePaymentPosition(options.cursor);
    const limit = Math.min(STUDENTS_PAYMENT_PAGE_MAX, Math.max(1, Math.floor(options.limit || STUDENTS_PAYMENT_PAGE_DEFAULT)));
    const { match } = paymentListFilter(options);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const perStudent = await Promise.all(
      [...new Set(studentIds)].map((id) => this.studentPayments(schoolId, id, context, client)),
    );
    const byId = new Map<string, PaymentEntity>();
    for (const p of perStudent.flat()) if (!byId.has(p.paymentId)) byId.set(p.paymentId, p);
    const position = (p: PaymentEntity) => ({ paidAt: paidTime(p), paymentId: p.paymentId });
    const ordered = [...byId.values()]
      .filter(match)
      .sort((a, b) => newestPaymentFirst(position(a), position(b)))
      .filter((p) => !after || newestPaymentFirst(position(p), after) > 0);
    const rows = ordered.slice(0, limit);
    const hasMore = ordered.length > limit;
    const targets = await this.resolveTargets(schoolId, rows, context);
    return {
      items: this.toDtosWithTargets(rows, targets),
      ...(hasMore ? { lastEvaluatedKey: encodePaymentPosition(position(rows[rows.length - 1])) } : {}),
      hasMore,
    };
  }

  /**
   * Up to `limit` payments of the matched `students`, student by student in
   * name order, newest first within each, read by key (`studentPayments`). A
   * payment that touches several matched students is listed once, under the
   * first of them in that order. At most SEARCH_STUDENTS_PER_REQUEST students
   * per request; the cursor names the student to resume at by name and id.
   */
  private async paymentsOfStudents(
    schoolId: string,
    students: MatchedStudent[],
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    match: (p: PaymentEntity) => boolean,
    limit: number,
    cursor: string | undefined,
  ): Promise<PaymentWalkPage> {
    const byId = new Map(students.map(s => [s.id, s]));
    const { index, offset } = resumeAt(students, decodeWalk(cursor));
    const slice = students.slice(index, index + SEARCH_STUDENTS_PER_REQUEST);
    const walked = await walkSubjects(
      slice.map(student => ({
        ...student,
        rows: () => this.paymentsWithTargets(schoolId, student.id, context, client, (p, t) => {
          if (!match(p)) return false;
          const first = firstInOrder(paymentStudentIds(p, t).map(id => byId.get(id)));
          return !first || first.id === student.id;
        }),
      })),
      offset,
      limit,
      index + slice.length < students.length,
    );
    return { ...walked, items: walked.items.map(r => r.p), targets: walked.items.map(r => r.t) };
  }

  /**
   * Up to `limit` payments touching the school's invoices whose number starts
   * with `prefix`, invoice by invoice in number order (GSI3 INVNUM#). A
   * payment on several such invoices is listed once, under the first. The
   * cursor names the invoice to resume at by number and id.
   */
  private async paymentsOfInvoices(
    schoolId: string,
    prefix: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    match: (p: PaymentEntity) => boolean,
    limit: number,
    cursor: string | undefined,
  ): Promise<PaymentWalkPage> {
    const walk = decodeWalk(cursor);
    const lower = GSIKeyBuilder.invoiceNumber(walk ? walk.k : prefix);
    const upper = GSIKeyBuilder.invoiceNumber(`${prefix}\uffff`);
    // The cursor's invoice number must lie inside this search's range, or the
    // BETWEEN inverts and DynamoDB rejects it.
    if (walk && (!walk.k.startsWith(prefix) || lower > upper)) throw new BadRequestException('Invalid cursor');
    const read = await this.dynamoDBClient.queryGSI<InvoiceEntity>(
      client, 'GSI3', GSIKeyBuilder.invoiceLookup(context.tenantId, schoolId), undefined, 'begins_with',
      undefined, undefined, undefined, SEARCH_STUDENTS_PER_REQUEST + 5, true, undefined, { lower, upper },
    );
    const invoices = read.items.map(inv => ({ id: inv.invoiceId, key: inv.invoiceNumber, inv }));
    const { index, offset } = resumeAt(invoices, walk);
    const slice = invoices.slice(index, index + SEARCH_STUDENTS_PER_REQUEST);
    const owner = (t: PaymentTarget[] | undefined) => firstInOrder(
      (t ?? []).flatMap(x => (x.kind === 'invoice' && x.invoiceNumber.startsWith(prefix) ? [{ id: x.invoiceId, key: x.invoiceNumber }] : [])),
    );
    const walked = await walkSubjects(
      slice.map(({ id, key, inv }) => ({
        id,
        key,
        rows: () => this.paymentsWithTargets(schoolId, inv.studentId, context, client, (p, t) => {
          if (!match(p)) return false;
          if (p.invoiceId !== id && !(p.applicationInvoiceIds ?? []).includes(id)) return false;
          const first = owner(t);
          return !first || first.id === id;
        }),
      })),
      offset,
      limit,
      index + slice.length < invoices.length || read.hasMore,
    );
    return { ...walked, items: walked.items.map(r => r.p), targets: walked.items.map(r => r.t) };
  }

  /** `studentPayments` with their resolved targets, kept where `keep` says. */
  private async paymentsWithTargets(
    schoolId: string,
    studentId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    keep: (p: PaymentEntity, t: PaymentTarget[] | undefined) => boolean,
  ): Promise<Array<{ p: PaymentEntity; t: PaymentTarget[] | undefined }>> {
    const payments = await this.studentPayments(schoolId, studentId, context, client);
    const targets = await this.resolveTargets(schoolId, payments, context);
    return payments.map((p, k) => ({ p, t: targets[k] })).filter(({ p, t }) => keep(p, t));
  }

  /** Every payment of this school that names `studentId`, newest first. */
  private async studentPayments(
    schoolId: string,
    studentId: string,
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
  ): Promise<PaymentEntity[]> {
    const gsi2pk = GSIKeyBuilder.studentScope(context.tenantId, studentId);
    const readAll = async <T>(skPrefix: string, filter: string, values: Record<string, unknown>, projection?: string) => {
      const rows: T[] = [];
      let startKey: Record<string, unknown> | undefined;
      for (let page = 0; page < STUDENT_PAYMENT_MAX_PAGES; page++) {
        const r = await this.dynamoDBClient.queryGSI<T>(
          client, 'GSI2', gsi2pk, skPrefix, 'begins_with', filter, values, undefined,
          QUERY_PAGE_SIZE, false, startKey, undefined, projection,
        );
        rows.push(...r.items);
        if (!r.lastEvaluatedKey) return rows;
        startKey = decodeCursor(r.lastEvaluatedKey);
      }
      this.logger.warn(`studentPayments: studentId=${studentId} ${skPrefix} rows past ${STUDENT_PAYMENT_MAX_PAGES} pages not read`);
      return rows;
    };
    const [direct, ledger] = await Promise.all([
      readAll<PaymentEntity>('PAYMENT#', 'schoolId = :schoolId', { ':schoolId': schoolId }),
      readAll<{ referenceId?: string }>('LEDGER#', 'entryType = :payment', { ':payment': 'payment' }, 'referenceId'),
    ]);
    const known = new Set(direct.map(p => p.paymentId));
    const viaLedger = [...new Set(ledger.map(l => l.referenceId).filter((id): id is string => !!id && !known.has(id)))];
    const fetched = viaLedger.length
      ? await this.dynamoDBClient.batchGetItems<PaymentEntity>(
        client,
        viaLedger.map(id => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.payment(schoolId, id) })),
      )
      : [];
    return [...direct, ...fetched]
      .filter(p => p.entityType === 'PAYMENT' && p.schoolId === schoolId)
      .sort((a, b) =>
        (b.paidAt ?? b.createdAt).localeCompare(a.paidAt ?? a.createdAt) || a.paymentId.localeCompare(b.paymentId));
  }

  /**
   * Round-3 B2 — `options.parentScoped` marks a Parent/Student caller (the
   * controller mirrors the recordManualPayment role probe). For those
   * callers a multi-target family payment row whose targets are NOT all
   * owned is REDACTED: `applications[]` and `familyId` are omitted from
   * the mapped response (schema-legal — both optional; the response
   * superRefine early-returns when applications is absent), keeping the
   * payment's own amount/receiptNumber/status. `applicationInvoiceIds` is
   * entity-internal and never emitted by the mapper on any path. Staff
   * callers (no flag) get full rows — unchanged.
   */
  async listByInvoice(
    schoolId: string,
    invoiceId: string,
    context: RequestContext,
    options: { parentScoped?: boolean } = {},
  ): Promise<Payment[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    // FB-4.5 — a multi-target family payment that settled this invoice has
    // invoiceId=null; it's matched via the denormalized
    // `applicationInvoiceIds` list (a DDB filter can't reach into the
    // applications[] object list). Single-target rows match the scalar.
    const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
      client,
      'GSI1',
      gsi1pk,
      'PAYMENT',
      'begins_with',
      'invoiceId = :invoiceId OR contains(applicationInvoiceIds, :invoiceId) OR contains(discountInvoiceIds, :invoiceId)',
      { ':invoiceId': invoiceId },
    );

    const targets = await this.resolveTargets(schoolId, result.items, context);
    if (!options.parentScoped) {
      return this.toDtosWithTargets(result.items, targets);
    }
    return this.mapWithMultiTargetRedaction(schoolId, result.items, targets, context);
  }

  /**
   * Round-3 B2 — map payment entities to DTOs, redacting multi-target rows
   * whose target students are not ALL linked to the caller (see
   * `listByInvoice` JSDoc). Fail-closed: an unresolvable target invoice
   * (missing row, failed linked-students fetch) counts as NOT owned.
   */
  private async mapWithMultiTargetRedaction(
    schoolId: string,
    entities: PaymentEntity[],
    targets: (PaymentTarget[] | undefined)[],
    context: RequestContext,
  ): Promise<Payment[]> {
    const isMultiTarget = (e: PaymentEntity): boolean =>
      !e.invoiceId && (e.applicationInvoiceIds?.length ?? 0) >= 2;
    // Every row here paid the invoice whose student the controller already
    // checked; only a row naming other students too needs the linked set.
    // #1484 — a discount on another student's invoice also needs the check.
    const discountStudents = (e: PaymentEntity) =>
      [...new Set((e.discounts ?? []).flatMap(d => (d.studentId ? [d.studentId] : [])))];
    const needsCheck = entities.map((e, i) =>
      isMultiTarget(e)
      || (targets[i] ? new Set(targets[i]!.map(t => t.studentId)).size > 1 : !e.invoiceId)
      || discountStudents(e).some(id => !(targets[i] ?? []).some(t => t.studentId === id)));
    const dtos = this.toDtosWithTargets(entities, targets);
    if (!needsCheck.some(Boolean)) return dtos;

    // Fails closed to [] on identity/academics trouble → all such rows redact.
    const linked = new Set(
      await this.identityClient.getLinkedStudentIds(context.userId, schoolId, context),
    );

    return dtos.map((dto, i) => {
      if (!needsCheck[i]) return dto;
      const rowTargets = targets[i];
      // Unresolved targets (a missing invoice) count as NOT owned.
      const ownsAll = !!rowTargets
        && rowTargets.every(t => linked.has(t.studentId))
        && previousBalanceStudentIds(entities[i]).every(id => linked.has(id))
        && discountStudents(entities[i]).every(id => linked.has(id));
      if (ownsAll) return dto;
      delete dto.applications;
      const ownDiscounts = (dto.discounts ?? []).filter(d => d.studentId !== undefined && linked.has(d.studentId));
      if (ownDiscounts.length > 0) dto.discounts = ownDiscounts;
      else delete dto.discounts;
      delete dto.familyId;
      delete dto.studentId;
      delete dto.studentName;
      delete dto.targets;
      const own = (rowTargets ?? []).filter(t => linked.has(t.studentId));
      if (own.length === 0) {
        dto.invoiceNumber = null;
        return dto;
      }
      return { ...dto, ...targetSummary(own), targets: own };
    });
  }

  /**
   * The student's grade for a payment's snapshot, or undefined. Bounded so a
   * slow academics call (the HTTP client retries for up to ~33 s) cannot push
   * the payment response past the API Gateway timeout; the payment is
   * committed either way and the grade is then recorded as unresolved.
   */
  private async snapshotGradeWithin(
    studentId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), GRADE_SNAPSHOT_TIMEOUT_MS);
    });
    try {
      const info = await Promise.race([
        this.identityClient.getStudentInfo(studentId, { ...context, schoolId }).catch(() => null),
        timedOut,
      ]);
      if (!info) {
        this.logger.warn(`grade snapshot unresolved for studentId=${studentId} schoolId=${schoolId}`);
      }
      return info?.gradeLevel || undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * What each payment went to, for display. Fail-soft: on a read error every
   * payment is left unresolved and the response carries no targets.
   */
  private async resolveTargets(
    schoolId: string,
    entities: PaymentEntity[],
    context: RequestContext,
  ): Promise<(PaymentTarget[] | undefined)[]> {
    try {
      return (await resolvePaymentTargets(entities, this.paymentTargetLoaders(schoolId, context))).targets;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`resolveTargets: payment targets unresolved for schoolId=${schoolId}: ${msg.slice(0, 200)}`);
      return entities.map(() => undefined);
    }
  }

  /** #1507: the display name of each payment's recorder, best-effort, one lookup per distinct user. */
  private async withCreatedByNames(payments: Payment[], context: RequestContext): Promise<Payment[]> {
    const ids = [...new Set(payments.map(p => p.paidBy).filter((id): id is string => !!id))];
    const names = new Map<string, string>();
    await Promise.all(ids.map(async (id) => {
      const hit = this.displayNameCache.get(`${context.tenantId}:${id}`);
      if (hit && hit.until > Date.now()) {
        if (hit.name) names.set(id, hit.name);
        return;
      }
      const name = (await this.identityClient.getUserDisplayName(id, context).catch(() => null))?.trim() || null;
      this.displayNameCache.set(`${context.tenantId}:${id}`, { name, until: Date.now() + 5 * 60_000 });
      if (name) names.set(id, name);
    }));
    return payments.map(p => (p.paidBy && names.has(p.paidBy) ? { ...p, createdByName: names.get(p.paidBy) } : p));
  }

  private toDtosWithTargets(entities: PaymentEntity[], targets: (PaymentTarget[] | undefined)[]): Payment[] {
    return entities.map((entity, i) => {
      const t = targets[i];
      return paymentEntityToDto(entity, t ? { ...targetSummary(t), targets: t } : undefined);
    });
  }

  private paymentTargetLoaders(schoolId: string, context: RequestContext): PaymentTargetLoaders {
    const batchGet = async <T>(entityKeys: string[]): Promise<T[]> => {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      return this.dynamoDBClient.batchGetItems<T>(
        client,
        entityKeys.map(entityKey => ({ tenantId: context.tenantId, entityKey })),
      );
    };
    return {
      getInvoices: (ids) => batchGet<InvoiceEntity>(ids.map(id => EntityKeyBuilder.invoice(schoolId, id))),
      getAccounts: (ids) => batchGet<BillingAccountEntity>(ids.map(id => EntityKeyBuilder.billingAccount(schoolId, id))),
    };
  }

  async getReceipt(
    schoolId: string,
    paymentId: string,
    context: RequestContext,
  ): Promise<Receipt> {
    const { receipt } = await this.getReceiptWithOwnershipTargets(schoolId, paymentId, context);
    return receipt;
  }

  /**
   * Review F3 (owner decision 2026-07-05): multi-target family receipts
   * require ownership of ALL target students on the parent-facing path.
   * Returns the receipt plus the DISTINCT studentIds the controller must
   * run `enforceStudentOwnership` over before releasing the receipt (JSON
   * or PDF): single-target → `[invoice.studentId]`, byte-identical to the
   * legacy single check; multi-target → every distinct target invoice's
   * studentId, in application order.
   */
  async getReceiptWithOwnershipTargets(
    schoolId: string,
    paymentId: string,
    context: RequestContext,
  ): Promise<{ receipt: Receipt; ownershipStudentIds: string[] }> {
    const payment = await this.get(schoolId, paymentId, context);
    const state = receiptState(payment);

    // A payment that did not go wholly to one invoice (several invoices, a
    // previous balance, or both) has no single invoice to project line items
    // from: its receipt lists what the money was applied to.
    if (!payment.invoiceId || receiptIsAllocation(payment)) {
      return this.getAllocationReceipt(schoolId, payment, state, context);
    }

    // Fetch the invoice for line item details, then look up the student
    // identity to surface the governance-correct identifiers (school roll
    // number + CEHRD/IEMIS) that replace the internal `studentId` UUID on
    // the operator-facing receipt. Identity lookup is best-effort: on
    // failure it returns null and the receipt falls back to the legacy
    // shape (studentId-only) rather than 5xx-ing.
    const invoice = await this.invoicesService.get(schoolId, payment.invoiceId, context);
    const [student, schoolName] = await Promise.all([
      this.identityClient.getStudentInfo(invoice.studentId, context),
      this.receiptSchoolName(schoolId, invoice.schoolName, context),
    ]);

    // `payment.paidBy` is the *recorder* — the staff user who entered the
    // payment — stored as a userId UUID. Resolve it to a display name so
    // the receipt's "Recorded By" line carries a human name, not a UUID.
    const recordedBy = await recorderName(this.identityClient, payment.paidBy, context);

    const credited = creditedAtReceipt(invoice, payment);
    const receipt: Receipt = {
      receiptNumber: payment.receiptNumber || `RCP-${paymentId.substring(0, 8)}`,
      paymentId: payment.id,
      invoiceNumber: invoice.invoiceNumber,
      transactionId: payment.gatewayTransactionId || payment.id,
      studentName: invoice.studentName,
      studentId: invoice.studentId,
      studentNumber: student?.studentNumber,
      emisStudentId: student?.emisStudentId,
      schoolName,
      paidDate: payment.paidAt || payment.createdAt,
      amount: payment.amount,
      currency: payment.currency,
      gateway: payment.gateway,
      gatewayDisplayName: gatewayDisplayName(payment.gateway),
      lineItems: invoice.lineItems.map(li => ({
        description: li.description,
        amount: li.amount,
        discount: li.discount,
        taxAmount: li.taxAmount,
        total: li.total,
      })),
      subtotal: invoice.subtotal,
      taxTotal: invoice.taxTotal,
      discountTotal: invoice.discountTotal,
      grandTotal: invoice.grandTotal,
      ...(credited > 0 ? { amountCredited: credited } : {}),
      taxBreakdown: {
        taxableAmount: invoice.subtotal - invoice.discountTotal,
        taxAmount: invoice.taxTotal,
      },
      paidBy: recordedBy,
      ...state,
      ...(payment.discounts ? { discounts: payment.discounts } : {}),
    };
    return { receipt, ownershipStudentIds: withDiscountStudents([invoice.studentId], payment) };
  }

  /**
   * Receipt JSON for a payment with no top-level invoice: a family payment
   * across several invoices, a previous-balance payment, or both.
   *
   * One line per thing the money went to (`Invoice {number} — {student}`,
   * `Previous balance — {student}`). Tax/discount detail stays on the
   * individual invoices — this is a PAYMENT receipt (money received), so its
   * own tax columns are zero and `grandTotal === payment.amount`.
   *
   * `studentId`/`studentName`: the Receipt contract requires a single
   * studentId; we emit the FIRST student touched, with all names joined in
   * `studentName`. Review F3 (owner decision 2026-07-05): the parent-facing
   * path requires ownership of EVERY student on the receipt — the controller
   * loops `enforceStudentOwnership` over `ownershipStudentIds`, so the
   * first-student `studentId` is display plumbing only, never the
   * access-control key.
   */
  private async getAllocationReceipt(
    schoolId: string,
    payment: Payment,
    state: ReceiptState,
    context: RequestContext,
  ): Promise<{ receipt: Receipt; ownershipStudentIds: string[] }> {
    const sources = await loadReceiptSources(payment, this.receiptSourceLoaders(schoolId, context));
    if (sources.kind !== 'allocation') {
      throw new Error(`Payment ${payment.id} has an invoice; its receipt is the invoice's.`);
    }
    const studentNames = sources.studentNames.join(', ');
    const [recordedBy, schoolName] = await Promise.all([
      recorderName(this.identityClient, payment.paidBy, context),
      this.receiptSchoolName(schoolId, sources.invoice?.schoolName, context),
    ]);
    const lineItems = [
      ...sources.invoiceRows.map(row => ({
        description: `Invoice ${row.invoiceNumber} — ${row.studentName}`,
        amount: row.amount,
      })),
      ...sources.previousBalanceRows.map(row => ({
        description: [previousBalanceLabel('en'), row.studentName].filter(Boolean).join(' — '),
        amount: row.amount,
      })),
    ];
    const allocated = lineItems.reduce((sum, line) => sum + line.amount, 0);

    const receipt: Receipt = {
      receiptNumber: payment.receiptNumber || `RCP-${payment.id.substring(0, 8)}`,
      paymentId: payment.id,
      invoiceNumber: receiptInvoiceLabel(sources.invoiceRows, 'en'),
      transactionId: payment.gatewayTransactionId || payment.id,
      studentName: studentNames,
      studentId: sources.studentIds[0],
      schoolName,
      paidDate: payment.paidAt || payment.createdAt,
      amount: payment.amount,
      currency: payment.currency,
      gateway: payment.gateway,
      gatewayDisplayName: gatewayDisplayName(payment.gateway),
      lineItems: lineItems.map(line => ({ ...line, taxAmount: 0, total: line.amount })),
      subtotal: allocated,
      taxTotal: 0,
      discountTotal: 0,
      grandTotal: payment.amount,
      taxBreakdown: {
        taxableAmount: allocated,
        taxAmount: 0,
      },
      paidBy: recordedBy,
      ...state,
      ...(payment.discounts ? { discounts: payment.discounts } : {}),
    };
    return { receipt, ownershipStudentIds: withDiscountStudents(sources.studentIds, payment) };
  }

  /** How `loadReceiptSources` reads the rows a receipt is drawn from. */
  private receiptSourceLoaders(schoolId: string, context: RequestContext): ReceiptSourceLoaders {
    return {
      getInvoices: (invoiceIds) =>
        invoiceIds.length === 1
          ? this.invoicesService.getEntity(schoolId, invoiceIds[0], context).then(inv => [inv])
          : this.getTargetInvoiceEntities(schoolId, invoiceIds, context),
      getAccountStudentName: async (studentId) => {
        const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
        const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
          client,
          context.tenantId,
          EntityKeyBuilder.billingAccount(schoolId, studentId),
        );
        return account?.studentName ?? null;
      },
    };
  }

  /**
   * FB-4.5 — load the target invoice ENTITIES of a multi-target payment in
   * APPLICATION order via one BatchGetItems. Throws 404 if any target row
   * has vanished (data corruption — a payment must never reference a
   * missing invoice).
   */
  private async getTargetInvoiceEntities(
    schoolId: string,
    invoiceIds: string[],
    context: RequestContext,
  ): Promise<InvoiceEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await this.dynamoDBClient.batchGetItems<InvoiceEntity>(
      client,
      invoiceIds.map(id => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.invoice(schoolId, id),
      })),
    );
    const byId = new Map(rows.map(r => [r.invoiceId, r]));
    return invoiceIds.map(id => {
      const row = byId.get(id);
      if (!row) {
        throw new NotFoundException({
          code: FinanceErrors.INVOICE_NOT_FOUND,
          message: `Invoice ${id} referenced by a payment application was not found`,
        });
      }
      return row;
    });
  }

  /**
   * FB-0.2 — the receipt's "issued by": the school's CURRENT name from
   * identity, the stored invoice snapshot when identity has none or fails.
   * The JSON receipt and the PDF both take it from here.
   */
  private async receiptSchoolName(
    schoolId: string,
    snapshot: string | undefined,
    context: RequestContext,
  ): Promise<string> {
    return (await this.currentSchoolName(schoolId, context)) ?? snapshot ?? '';
  }

  /** The school's current name, or null (logged) when identity has none or fails. Never throws. */
  private async currentSchoolName(schoolId: string, context: RequestContext): Promise<string | null> {
    try {
      const name = await this.identityClient.getSchoolName(schoolId, context);
      if (!name) {
        this.logger.warn(`receipt: school name lookup returned no name for schoolId=${schoolId} — falling back to stored snapshot`);
      }
      return name || null;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `receipt: school name lookup failed schoolId=${schoolId}: ${message.slice(0, 200)} — falling back to stored snapshot`,
      );
      return null;
    }
  }

  /**
   * Render the payment receipt as a PDF buffer. Sprint C.1.6 — the
   * second user-visible PDF endpoint in EdForge (closes C.1 phase).
   *
   * Orchestration only — every piece of rendering logic lives in
   * `renderReceiptToPdfBuffer`. This method:
   *   1. Loads Payment + Invoice ENTITIES (raw, not DTOs) in parallel
   *      with branding + template config from identity. The renderer
   *      needs the full entity shape (more fields than the JSON DTOs).
   *   2. Enforces `status === 'completed'` — receipts are only valid for
   *      completed payments (mirror of the existing `getReceipt()` JSON
   *      endpoint's check, but with a typed errorCode for the binary
   *      endpoint).
   *   3. Parallel-fetches branding (catch-and-degrade to null) +
   *      template config (relies on C.1.4 5xx fallback).
   *   4. Calls the pure renderer.
   *   5. Emits a structured `pdf_generated` CloudWatch log line
   *      (sizeBytes + templateSource + paymentId, mirror of C.1.5). When
   *      `PDF_TIMING_ENABLED=true` is set on the task definition, the log
   *      line carries per-call stage timings: `stagePaymentDdbMs`,
   *      `stageInvoiceDdbMs`, `stageBrandingMs`, `stageTemplateMs`,
   *      `stageFanout1WallMs`, `stageStudentInfoMs`, `stageRecordedByMs`,
   *      `stageFanout2WallMs`, `stageRenderMs`. Gated so it is off by
   *      default in prod per the locked Sprint 0.1 plan.
   *
   * Ownership enforcement happens at the CONTROLLER before this is
   * called (mirror of the existing `getReceipt` controller pattern).
   *
   * `fallbackArchetype: 'PABSON'` is passed to `getCurrentTemplate` so
   * if identity is mid-deploy and 5xx-ing, PABSON tenants still get the
   * dual-language Nepali defaults rather than degrading to GENERIC.
   */
  async getReceiptPdf(
    schoolId: string,
    paymentId: string,
    context: RequestContext,
    options?: { fallbackArchetype?: PdfArchetype },
  ): Promise<Buffer> {
    const tStart = Date.now();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, paymentId),
    );
    if (!payment) throw new NotFoundException(`Payment ${paymentId} not found`);
    const tAfterPaymentDdb = Date.now();

    // Same rule as `getReceipt()`: a payment that completed has a receipt,
    // voided or refunded since included (the PDF is marked so).
    const state = receiptState(payment);

    // EPIC-FB FB-4.5 — multi-target family payment: no single parent
    // invoice. All target entities load in one BatchGetItems; the FIRST
    // (canonical plan order) supplies the school-level context and the
    // renderer gets a per-invoice breakdown instead of line items.

    // Fan-out 1: invoice entity/entities (DDB) + branding (identity HTTP) +
    // template config (identity HTTP). Sprint 0.1 times each call
    // individually so the spike can isolate which call dominates
    // — not just the combined wall-clock of the Promise.all.
    const invoiceDdbStart = Date.now();
    const invoicePromise = loadReceiptSources(payment, this.receiptSourceLoaders(schoolId, context))
      .then((result) => ({ result, ms: Date.now() - invoiceDdbStart }));

    const brandingStart = Date.now();
    const brandingPromise = this.identityClient
      .getBranding(schoolId, context)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `getReceiptPdf: branding fetch failed schoolId=${schoolId} paymentId=${paymentId}: ` +
            `${message.slice(0, 200)} — rendering without branding`,
        );
        return { branding: null, urls: undefined };
      })
      .then((result) => ({ result, ms: Date.now() - brandingStart }));

    const templateStart = Date.now();
    const templatePromise = this.identityClient
      .getCurrentTemplate(schoolId, 'RECEIPT', context, {
        fallbackArchetype: options?.fallbackArchetype ?? 'PABSON',
      })
      .then((result) => ({ result, ms: Date.now() - templateStart }));

    const schoolNamePromise = this.currentSchoolName(schoolId, context);
    const timeZonePromise = Promise.resolve(this.identityClient.getTenantTimezone?.(context)).catch(() => null);

    const [invoiceTimed, brandingTimed, templateTimed, currentSchoolName] = await Promise.all([
      invoicePromise,
      brandingPromise,
      templatePromise,
      schoolNamePromise,
    ]);
    const sources = invoiceTimed.result;
    const invoice = sources.invoice
      && ((await this.invoicesService.inCurrentYearNames?.(schoolId, [sources.invoice], context))?.[0] ?? sources.invoice);
    const brandingResult = brandingTimed.result;
    const templateResponse = templateTimed.result;
    const tAfterFanout1 = Date.now();

    // Fan-out 2: student lookup + recordedBy resolution. Both depend on
    // `invoice` (resolved above) and are best-effort — lookup failure
    // degrades the receipt rather than 5xx. Each call individually timed
    // so the spike can attribute fan-out-2 cost. FB-4.5: a multi-target
    // payment has no single student, so the roll-number/IEMIS block is
    // skipped.
    const studentInfoStart = Date.now();
    const studentInfoPromise = (
      // Roll and IEMIS numbers identify ONE student; a receipt spanning
      // several shows none.
      sources.studentIds.length === 1
        ? this.identityClient.getStudentInfo(sources.studentIds[0], context)
        : Promise.resolve(null)
    ).then((result) => ({ result, ms: Date.now() - studentInfoStart }));

    const recordedByStart = Date.now();
    const recordedByPromise = recorderName(
      this.identityClient,
      payment.paidBy,
      context,
    ).then((result) => ({ result, ms: Date.now() - recordedByStart }));

    const [studentTimed, recordedByTimed] = await Promise.all([
      studentInfoPromise,
      recordedByPromise,
    ]);
    const student = studentTimed.result;
    const recordedBy = recordedByTimed.result;
    const tAfterFanout2 = Date.now();

    // Same cast-at-JSON-boundary rationale as the invoice path (C.1.5).
    const templateConfig = templateResponse.templateConfig as unknown as ReceiptTemplateConfig;

    // Plan §5d — logo optimization parity with the bulk receipt worker.
    // See the parallel comment in invoices.service.ts:getPdf for the byte-
    // forensic rationale. Fail-open: on any error the optimizer returns
    // the original URL unchanged. Individual endpoints use the service's
    // default 3 s fetch timeout (bulk workers pass 10 s explicitly).
    const optimizedLogoSrc = await this.pdfLogoOptimizer.optimize(
      brandingResult.urls?.logo,
    );
    const urlsWithOptimizedLogo = brandingResult.urls
      ? { ...brandingResult.urls, logo: optimizedLogoSrc }
      : undefined;

    // Override `payment.paidBy` for the renderer with the resolved name
    // so the receipt's "Recorded By" line shows a human, not a UUID.
    const buffer = await renderReceiptToPdfBuffer({
      payment: { ...payment, paidBy: recordedBy },
      state,
      invoice: invoice && currentSchoolName ? { ...invoice, schoolName: currentSchoolName } : invoice,
      schoolName: currentSchoolName ?? undefined,
      branding: brandingResult.branding,
      urls: urlsWithOptimizedLogo,
      templateConfig,
      locale: resolvePrimaryLocale(templateConfig.labelLanguages),
      timeZone: await timeZonePromise,
      studentNumber: student?.studentNumber,
      emisStudentId: student?.emisStudentId,
      ...(sources.kind === 'allocation'
        ? {
            multiTargetBreakdown: sources.invoiceRows,
            previousBalanceBreakdown: sources.previousBalanceRows,
          }
        : {}),
    });
    const tAfterRender = Date.now();

    // Fire-and-forget structured audit log — same shape as invoice path.
    // Stage-level timings gated behind PDF_TIMING_ENABLED so the log
    // shape stays identical to the pre-Sprint-0.1 audit line by default.
    const timingEnabled = process.env.PDF_TIMING_ENABLED === 'true';
    this.logger.log(
      JSON.stringify({
        event: 'pdf_generated',
        docType: 'RECEIPT',
        schoolId,
        paymentId,
        invoiceId: payment.invoiceId,
        receiptNumber: payment.receiptNumber ?? `RCP-${paymentId.substring(0, 8)}`,
        userId: context.userId,
        tenantId: context.tenantId,
        sizeBytes: buffer.length,
        templateSource: templateResponse.source,
        templateId: templateResponse.templateId,
        durationMs: tAfterRender - tStart,
        ...(timingEnabled && {
          stagePaymentDdbMs: tAfterPaymentDdb - tStart,
          stageInvoiceDdbMs: invoiceTimed.ms,
          stageBrandingMs: brandingTimed.ms,
          stageTemplateMs: templateTimed.ms,
          stageFanout1WallMs: tAfterFanout1 - tAfterPaymentDdb,
          stageStudentInfoMs: studentTimed.ms,
          stageRecordedByMs: recordedByTimed.ms,
          stageFanout2WallMs: tAfterFanout2 - tAfterFanout1,
          stageRenderMs: tAfterRender - tAfterFanout2,
        }),
      }),
    );

    return buffer;
  }

  /**
   * Initiate a gateway payment session.
   * Creates a pending payment, calls the gateway adapter for redirect info.
   */
  async initiatePayment(
    schoolId: string,
    dto: InitiatePaymentRequest,
    context: RequestContext,
  ): Promise<InitiatePaymentResponse> {
    // No adapter means no way to confirm money moved, and a gateway the
    // school has switched off takes no payments: refuse before writing, so a
    // refusal never leaves a pending payment behind.
    this.assertGatewayAvailable(dto.gateway);
    const gatewayConfig = await this.gatewayConfigService.getEntity(schoolId, dto.gateway, context);
    if (!gatewayConfig.isEnabled) {
      throw new BadRequestException({ code: FinanceErrors.GATEWAY_NOT_ENABLED, message: `Gateway '${dto.gateway}' is not enabled for this school` });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // 1. Validate invoice
    const invoice = await this.invoicesService.getEntity(schoolId, dto.invoiceId, context);

    if (invoice.status === 'paid') {
      throw new BadRequestException({ code: FinanceErrors.INVOICE_ALREADY_PAID, message: 'Invoice is already fully paid' });
    }
    if (invoice.status === 'cancelled' || invoice.status === 'written_off') {
      throw new BadRequestException({ code: FinanceErrors.INVOICE_CANCELLED, message: `Cannot pay a ${invoice.status} invoice` });
    }
    if (dto.amount > invoice.amountDue) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_EXCEEDS_DUE,
        message: `Payment amount (${dto.amount}) exceeds amount due (${invoice.amountDue})`,
        params: { amount: dto.amount, amountDue: invoice.amountDue },
      });
    }

    // 1a. Sprint C2.T2 — payment currency must match invoice currency.
    if (dto.currency && dto.currency !== invoice.currency) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_CURRENCY_MISMATCH,
        message: `Payment currency (${dto.currency}) does not match invoice currency (${invoice.currency})`,
        params: { paymentCurrency: dto.currency, invoiceCurrency: invoice.currency },
      });
    }

    // 2. No second payment while an earlier one for this bill is unconfirmed.
    await this.assertNoUnconfirmedOnlinePayment(schoolId, [invoice], context);

    // 3. Create a pending payment.
    // Sprint A.2 — same gradeLevel snapshot as the manual path above.
    const sessionId = uuid();
    const paymentEntity = createPaymentEntity(
      context.tenantId,
      schoolId,
      {
        invoiceId: dto.invoiceId,
        studentAccountId: invoice.studentAccountId,
        studentId: invoice.studentId,
        amount: dto.amount,
        currency: invoice.currency,
        gateway: dto.gateway,
        gatewaySessionId: sessionId,
        paidBy: context.userId,
        gradeLevel: invoice.gradeLevel,
        gradeLevelResolutionStatus: invoice.gradeLevelResolutionStatus,
      },
      context.userId,
    );

    paymentEntity.metadata = {
      returnUrl: dto.returnUrl,
      cancelUrl: dto.cancelUrl,
    };

    await this.writeStart(client, [
      { Put: { TableName: this.dynamoDBClient.getTableName(), Item: paymentEntity } },
      this.claimOnlineStart(invoice, paymentEntity.paymentId),
    ]);

    // Store SESSION mapping entity for O(1) verification lookup (replaces partition scan)
    const sessionEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.paymentSession(sessionId),
      entityType: 'PAYMENT_SESSION' as const,
      paymentId: paymentEntity.paymentId,
      schoolId,
      invoiceId: dto.invoiceId,
      studentId: invoice.studentId,
      ttl: Math.floor(Date.now() / 1000) + 24 * 60 * 60, // 24h auto-cleanup
      createdAt: new Date().toISOString(),
      createdBy: context.userId,
      updatedAt: new Date().toISOString(),
      updatedBy: context.userId,
      version: 1,
    };
    await this.dynamoDBClient.putItem(client, sessionEntity);

    this.logger.log({
      action: 'payment.initiated',
      schoolId,
      invoiceId: dto.invoiceId,
      paymentId: paymentEntity.paymentId,
      gateway: dto.gateway,
      amount: dto.amount,
      sessionId,
    });

    // 3. Call the gateway adapter
    const adapter = this.gatewayRegistry.getAdapter(dto.gateway);
    const adapterResult = await adapter.initiatePayment(
      {
        transactionId: sessionId,
        amount: dto.amount,
        taxAmount: 0,
        successUrl: dto.returnUrl,
        failureUrl: dto.cancelUrl,
        productName: `Invoice payment - ${dto.invoiceId.substring(0, 8)}`,
      },
      gatewayConfig,
    ).catch((err: unknown) => this.abandonUnstarted(paymentEntity, context, err));

    // Store gateway-specific session ID if different from ours (e.g. Khalti pidx)
    if (adapterResult.gatewaySessionId && adapterResult.gatewaySessionId !== sessionId) {
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        paymentEntity.entityKey,
        'SET metadata.gatewayPidx = :pidx',
        { ':pidx': adapterResult.gatewaySessionId },
      );
    }

    return {
      paymentSessionId: sessionId,
      redirectUrl: adapterResult.redirectUrl,
      expiresAt: adapterResult.expiresAt || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      method: adapterResult.method,
      ...(adapterResult.formData ? { formData: adapterResult.formData } : {}),
    };
  }

  /**
   * #2366 — start one gateway payment for several bills. Every bill is read
   * now and must be open, at this school, in one currency and owe at least
   * its chosen amount; the chosen amounts sum to the payment to the paisa.
   * Writes one pending payment carrying the split as `applications` (nothing
   * is applied until the gateway confirms) and its session row. Retries are
   * replayed by the route's Idempotency-Key; ownership of every bill's
   * student is checked by the controller.
   */
  async initiateMultiPayment(
    schoolId: string,
    dto: InitiateMultiPaymentRequest,
    context: RequestContext,
  ): Promise<InitiateMultiPaymentResponse> {
    this.assertGatewayAvailable(dto.gateway);
    const gatewayConfig = await this.gatewayConfigService.getEntity(schoolId, dto.gateway, context);
    if (!gatewayConfig.isEnabled) {
      throw new BadRequestException({ code: FinanceErrors.GATEWAY_NOT_ENABLED, message: `Gateway '${dto.gateway}' is not enabled for this school` });
    }

    const invoices = await Promise.all(
      dto.applications.map((a) => this.invoicesService.getEntity(schoolId, a.invoiceId, context)),
    );
    const applications = planMultiBillSplit(dto.amount, invoices, dto.applications);

    const currencies = [...new Set(invoices.map((inv) => inv.currency))];
    if (currencies.length > 1) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_CURRENCY_MISMATCH,
        message: `The bills carry mixed currencies (${currencies.join(', ')}); a payment settles one currency.`,
        params: { currencies },
      });
    }
    if (dto.currency && dto.currency !== currencies[0]) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_CURRENCY_MISMATCH,
        message: `Payment currency (${dto.currency}) does not match invoice currency (${currencies[0]})`,
        params: { paymentCurrency: dto.currency, invoiceCurrency: currencies[0] },
      });
    }

    await this.assertNoUnconfirmedOnlinePayment(schoolId, invoices, context);

    const byId = new Map(invoices.map((inv) => [inv.invoiceId, inv]));
    const studentIds = [...new Set(applications.map((a) => byId.get(a.invoiceId)!.studentId))];
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sessionId = uuid();
    const paymentEntity = createPaymentEntity(
      context.tenantId,
      schoolId,
      {
        invoiceId: null,
        studentAccountId: null,
        studentId: null,
        amount: dto.amount,
        currency: currencies[0],
        gateway: dto.gateway,
        gatewaySessionId: sessionId,
        paidBy: context.userId,
        applications,
      },
      context.userId,
    );
    paymentEntity.metadata = { returnUrl: dto.returnUrl, cancelUrl: dto.cancelUrl };

    const now = new Date().toISOString();
    const tableName = this.dynamoDBClient.getTableName();
    await this.writeStart(client, [
      { Put: { TableName: tableName, Item: paymentEntity, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Put: {
          TableName: tableName,
          Item: {
            tenantId: context.tenantId,
            entityKey: EntityKeyBuilder.paymentSession(sessionId),
            entityType: 'PAYMENT_SESSION',
            paymentId: paymentEntity.paymentId,
            schoolId,
            invoiceIds: applications.map((a) => a.invoiceId),
            studentIds,
            ttl: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
            createdAt: now,
            createdBy: context.userId,
            updatedAt: now,
            updatedBy: context.userId,
            version: 1,
          },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
      ...invoices.map((inv) => this.claimOnlineStart(inv, paymentEntity.paymentId)),
    ]);

    this.logger.log({
      action: 'payment.initiated',
      schoolId,
      multiBill: true,
      paymentId: paymentEntity.paymentId,
      gateway: dto.gateway,
      amount: dto.amount,
      applications: applications.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount })),
      sessionId,
    });

    const adapter = this.gatewayRegistry.getAdapter(dto.gateway);
    const adapterResult = await adapter.initiatePayment(
      {
        transactionId: sessionId,
        amount: dto.amount,
        taxAmount: 0,
        successUrl: dto.returnUrl,
        failureUrl: dto.cancelUrl,
        productName: `Payment for ${applications.length} invoices`,
      },
      gatewayConfig,
    ).catch((err: unknown) => this.abandonUnstarted(paymentEntity, context, err));
    if (adapterResult.gatewaySessionId && adapterResult.gatewaySessionId !== sessionId) {
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        paymentEntity.entityKey,
        'SET metadata.gatewayPidx = :pidx',
        { ':pidx': adapterResult.gatewaySessionId },
      );
    }

    return {
      paymentSessionId: sessionId,
      redirectUrl: adapterResult.redirectUrl,
      expiresAt: adapterResult.expiresAt || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      method: adapterResult.method,
      ...(adapterResult.formData ? { formData: adapterResult.formData } : {}),
      paymentId: paymentEntity.paymentId,
      amount: dto.amount,
      applications,
    };
  }

  /**
   * Verify a payment after gateway callback redirect.
   * Calls the gateway adapter to verify, then marks completed or failed.
   */
  async verifyPayment(
    sessionId: string,
    callbackData: Record<string, string>,
    context: RequestContext,
  ): Promise<VerifyPaymentResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // O(1) session lookup via SESSION mapping entity (replaces partition scan)
    const sessionMapping = await this.dynamoDBClient.getItem<{
      paymentId: string;
      schoolId: string;
      invoiceId: string;
    }>(client, context.tenantId, EntityKeyBuilder.paymentSession(sessionId));

    if (!sessionMapping) {
      throw new NotFoundException(`Payment session ${sessionId} not found`);
    }

    const paymentEntityKey = EntityKeyBuilder.payment(sessionMapping.schoolId, sessionMapping.paymentId);
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      paymentEntityKey,
    );

    if (!payment) {
      throw new NotFoundException(`Payment ${sessionMapping.paymentId} not found for session ${sessionId}`);
    }

    // If already completed/failed, return current state (idempotent)
    if (payment.status !== 'pending') {
      this.logger.log({
        action: 'payment.verify_idempotent',
        sessionId,
        paymentId: payment.paymentId,
        existingStatus: payment.status,
      });
      const paymentDto = paymentEntityToDto(payment);
      return {
        payment: paymentDto,
        ...(await this.verifyInvoiceSummaries(payment, context)),
        receipt: payment.status === 'completed'
          ? await this.getReceipt(payment.schoolId, payment.paymentId, context)
          : null,
        status: payment.status as 'completed' | 'failed' | 'cancelled',
      };
    }

    // A pending payment is completed only on the gateway's confirmation.
    this.assertGatewayAvailable(payment.gateway);
    const gatewayConfig = await this.gatewayConfigService.getEntity(
      payment.schoolId,
      payment.gateway,
      context,
    );
    const adapter = this.gatewayRegistry.getAdapter(payment.gateway);

    let verifyResult: GatewayVerifyResult;
    try {
      verifyResult = await adapter.verifyPayment(
        { transactionId: sessionId, amount: payment.amount, callbackData: providerCallbackData(payment, callbackData) },
        gatewayConfig,
      );
    } catch (error: any) {
      this.logger.error(`Gateway verification error for ${sessionId}: ${error.message}`);
      verifyResult = {
        success: false,
        status: 'pending',
        failureReason: `Gateway error: ${error.message}`,
      };
    }

    if (verifyResult.success) {
      return this.completePayment(payment, verifyResult.gatewayTransactionId, context);
    } else if (verifyResult.status === 'pending') {
      // Still pending at gateway — return current state without updating
      const paymentDto = paymentEntityToDto(payment);
      return {
        payment: paymentDto,
        ...(await this.verifyInvoiceSummaries(payment, context)),
        receipt: null,
        status: 'failed', // report as failed for now; frontend can retry
      };
    } else {
      return this.failPayment(payment, verifyResult.failureReason, context);
    }
  }

  /**
   * The provider confirmed money the bill can no longer take (paid another way,
   * or twice). The payment stays pending; the error line is what says so.
   */
  private assertBillCanTake(payment: PaymentEntity, check: () => void): void {
    try {
      check();
    } catch (err) {
      this.logger.error({
        action: 'payment.confirmed_not_applied',
        schoolId: payment.schoolId,
        paymentId: payment.paymentId,
        gateway: payment.gateway,
        amount: payment.amount,
      });
      throw err;
    }
  }

  private assertGatewayAvailable(gateway: string): void {
    if (!this.gatewayRegistry.hasAdapter(gateway)) {
      throw new BadRequestException({
        code: FinanceErrors.GATEWAY_NOT_ENABLED,
        message: `Online payment through '${gateway}' is not available. Record the payment manually.`,
      });
    }
  }

  /**
   * The cleanup job's completion of a payment the provider confirms: the same
   * single transaction as verify, on the job's client.
   */
  async settleFromSweep(
    client: DynamoDBDocumentClient,
    payment: PaymentEntity,
    gatewayTransactionId: string | undefined,
  ): Promise<void> {
    const context = {
      tenantId: payment.tenantId, userId: 'system:payment-sweep', role: 'System', email: '', jwtToken: '',
    } as RequestContext;
    // No user token here: the zone is the one stored in the finance table.
    const zone = await this.dynamoDBClient
      .getItem<{ timeZone?: string }>(client, payment.tenantId, EntityKeyBuilder.tenantTimezone())
      .catch(() => null);
    const receiptDay = localIsoDate(isValidTimeZone(zone?.timeZone) ? zone!.timeZone! : null);
    if (!payment.invoiceId && (payment.applications?.length ?? 0) > 1) {
      await this.settleMultiPayment(client, payment, gatewayTransactionId, context, receiptDay);
    } else {
      await this.settleSinglePayment(client, payment, gatewayTransactionId, context, receiptDay);
    }
  }

  /**
   * Mark a pending payment as completed, apply to invoice, record ledger.
   */
  private async completePayment(
    payment: PaymentEntity,
    gatewayTransactionId: string | undefined,
    context: RequestContext,
  ): Promise<VerifyPaymentResponse> {
    if (!payment.invoiceId && payment.gatewaySessionId && (payment.applications?.length ?? 0) > 1) {
      return this.completeMultiPayment(payment, gatewayTransactionId, context);
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const settled = await this.settleSinglePayment(client, payment, gatewayTransactionId, context);
    const invoice = await this.invoicesService.get(payment.schoolId, payment.invoiceId!, context);

    return {
      payment: paymentEntityToDto(settled),
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        status: invoice.status,
        amountDue: invoice.amountDue,
        grandTotal: invoice.grandTotal,
      },
      receipt: await this.getReceipt(payment.schoolId, payment.paymentId, context),
      status: 'completed',
    };
  }

  /** Writes the payment, its bill, the ledger and the audit row together; answers the payment as written. */
  private async settleSinglePayment(
    client: DynamoDBDocumentClient,
    payment: PaymentEntity,
    gatewayTransactionId: string | undefined,
    context: RequestContext,
    receiptDay?: string,
  ): Promise<PaymentEntity> {
    // EPIC-FB FB-4.4 — gateway payments are single-invoice by construction
    // (initiatePayment always stamps invoiceId + studentId; multi-target
    // exists only on the manual path, which never lands here as 'pending').
    // Guard so the nullable FB-4.1 fields can never flow into the
    // single-invoice completion math below.
    if (!payment.invoiceId || !payment.studentId) {
      throw new BadRequestException(
        `completePayment requires a single-invoice payment; payment ${payment.paymentId} `
        + `carries no single invoiceId/studentId (multi-target payments complete at record time).`,
      );
    }
    const now = new Date().toISOString();
    const receiptNumber = await this.sequenceService.nextReceiptNumber(
      client,
      context.tenantId,
      payment.schoolId,
      undefined,
      receiptDay ?? await schoolToday(this.identityClient, context),
    );

    // Sprint C2.B.T4 — atomic completion: collapse the four DDB writes
    // (mark payment completed + apply to invoice + ledger entry +
    // billing account update) into a single TransactWriteItems. Receipt
    // sequence (above) is monotonic — wasted numbers on a rolled-back
    // transaction are fine.
    const accountKey = EntityKeyBuilder.billingAccount(payment.schoolId, payment.studentId);
    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(
      client,
      context.tenantId,
      accountKey,
    );
    if (!account) {
      throw new NotFoundException({
        code: FinanceErrors.ACCOUNT_NOT_FOUND,
        message: `Billing account for student ${payment.studentId} at school ${payment.schoolId} not found`,
      });
    }
    const invoiceEntity = await this.invoicesService.getEntity(payment.schoolId, payment.invoiceId, context, client);
    if (!invoiceEntity) {
      throw new NotFoundException({
        code: FinanceErrors.INVOICE_NOT_FOUND,
        message: `Invoice ${payment.invoiceId} not found`,
      });
    }

    this.assertBillCanTake(payment, () =>
      assertSplitStillFits([{ targetType: 'invoice', invoiceId: payment.invoiceId!, amount: payment.amount }], [invoiceEntity]));

    let paymentUpdateExpr =
      'SET #status = :newStatus, paidAt = :now, receiptNumber = :receipt, updatedAt = :now, #v = #v + :one, gsi1sk = :newGsi1sk, gsi3pk = :gsi3pk, gsi3sk = :gsi3sk';
    const paymentExprValues: Record<string, any> = {
      ':newStatus': 'completed',
      ':pending': 'pending',
      ':now': now,
      ':receipt': receiptNumber,
      ':gsi3pk': GSIKeyBuilder.invoiceLookup(context.tenantId, payment.schoolId),
      ':gsi3sk': GSIKeyBuilder.receiptNumber(receiptNumber),
      ':one': 1,
      ':currentVersion': payment.version,
      ':newGsi1sk': GSIKeyBuilder.entitySort('PAYMENT', `completed#${now}`),
    };
    if (gatewayTransactionId) {
      paymentUpdateExpr += ', gatewayTransactionId = :gtxId';
      paymentExprValues[':gtxId'] = gatewayTransactionId;
    }
    // Sprint A.5 Codex P2 — re-key gsi14sk on completion so the
    // GSI14 list-by-grade ordering reflects the actual processed
    // time (when the gateway confirmed), not the initial creation
    // time. Sparse: only re-key when this payment carries the
    // gradeLevel snapshot — pending payments without grade don't
    // populate gsi14pk/sk at all.
    if (payment.gradeLevel) {
      paymentUpdateExpr += ', gsi14sk = :newGsi14sk';
      paymentExprValues[':newGsi14sk'] = GSIKeyBuilder.entitySort('PAYMENT', now);
    }

    const tableName = this.dynamoDBClient.getTableName();
    const applyItem = this.invoicesService.buildApplyPaymentTransactItem(
      invoiceEntity,
      payment.amount,
      context,
    );
    const ledger = await this.studentAccountsService.buildLedgerEntryTransactItems(
      account,
      'payment',
      payment.paymentId,
      `Payment ${receiptNumber} via ${gatewayDisplayName(payment.gateway)}`,
      0,
      payment.amount,
      context,
    );

    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: tableName,
            Key: { tenantId: payment.tenantId, entityKey: payment.entityKey },
            UpdateExpression: paymentUpdateExpr,
            ExpressionAttributeValues: paymentExprValues,
            ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
            ConditionExpression: '#v = :currentVersion AND #status = :pending',
          },
        },
        applyItem.item,
        ...ledger.items,
        buildAuditPut(tableName, context.tenantId, {
          action: 'payment.completed',
          subjectType: 'PAYMENT',
          subjectId: payment.paymentId,
          schoolId: payment.schoolId,
          studentId: payment.studentId,
          amount: payment.amount,
          refs: {
            invoiceIds: [payment.invoiceId],
            receiptNumber,
            ledgerEntryIds: [ledger.ledgerEntry.entryId],
            gatewayTransactionId,
          },
          before: { status: payment.status },
          after: { status: 'completed', gateway: payment.gateway },
        }, context),
      ]);
    } catch (err: any) {
      const errorName = err?.name ?? '';
      if (errorName === 'TransactionCanceledException') {
        const reasons = (err?.CancellationReasons as { Code?: string; Message?: string }[] | undefined) ?? [];
        const labels = ['payment_complete', 'invoice_apply', 'ledger_put', 'account_update', 'audit_put'];
        const detail = reasons.map((r, i) => `${labels[i] ?? `op_${i}`}=${r?.Code ?? 'OK'}`).join(', ');
        this.logger.warn({
          action: 'payment.complete_transaction_cancelled',
          schoolId: payment.schoolId,
          invoiceId: payment.invoiceId,
          paymentId: payment.paymentId,
          detail,
        });
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: `Payment completion rolled back due to concurrent modification. Reasons: ${detail}. Please retry.`,
        });
      }
      throw err;
    }

    this.logger.log({
      action: 'payment.completed',
      paymentId: payment.paymentId,
      schoolId: payment.schoolId,
      invoiceId: payment.invoiceId,
      amount: payment.amount,
      gateway: payment.gateway,
      receiptNumber,
      gatewayTransactionId,
      ledgerEntryId: ledger.ledgerEntry.entryId,
    });

    // Publish event AFTER the transaction commits.
    await this.eventsService.publishPaymentCompleted(
      context.tenantId,
      payment.schoolId,
      payment.paymentId,
      payment.invoiceId,
      payment.amount,
      payment.gateway,
    ).catch(err => this.logger.error(`Failed to publish PaymentCompleted: ${err.message}`));

    // The row as the transaction left it, without a second read.
    return {
      ...payment,
      status: 'completed',
      paidAt: now,
      receiptNumber,
      version: payment.version + 1,
      ...(gatewayTransactionId ? { gatewayTransactionId } : {}),
      gsi1sk: GSIKeyBuilder.entitySort('PAYMENT', `completed#${now}`),
      updatedAt: now,
    };
  }

  /**
   * #2366 — the gateway confirmed a several-bill payment. Every bill takes
   * exactly its share of `applications`; the payment, each bill, each
   * student's ledger lines and account, and an audit row per student commit
   * in one transaction. A bill that now owes less than its share (paid or
   * changed meanwhile) refuses the whole completion with 409 and writes
   * nothing: the payment stays pending for finance staff, as a single-bill
   * payment does when its bill is no longer open. A concurrent completion
   * (callback retry) loses the version check and answers the stored result.
   */
  private async completeMultiPayment(
    payment: PaymentEntity,
    gatewayTransactionId: string | undefined,
    context: RequestContext,
  ): Promise<VerifyPaymentResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const settled = await this.settleMultiPayment(client, payment, gatewayTransactionId, context);
    return {
      payment: paymentEntityToDto(settled),
      ...(await this.verifyInvoiceSummaries(settled, context)),
      receipt: settled.status === 'completed' ? await this.getReceipt(settled.schoolId, settled.paymentId, context) : null,
      status: settled.status as 'completed' | 'failed' | 'cancelled',
    };
  }

  /** Writes the payment, every bill, ledger line and audit row together; answers the payment as it now stands. */
  private async settleMultiPayment(
    client: DynamoDBDocumentClient,
    payment: PaymentEntity,
    gatewayTransactionId: string | undefined,
    context: RequestContext,
    receiptDay?: string,
  ): Promise<PaymentEntity> {
    const schoolId = payment.schoolId;
    const applications = (payment.applications ?? []).filter(
      (a): a is SplitApplication => a.targetType === 'invoice',
    );
    if (applications.length !== (payment.applications ?? []).length || cmpMoney(sumMoney(applications, (a) => a.amount), payment.amount) !== 0) {
      throw new ConflictException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: `Payment ${payment.paymentId} does not split into invoices that sum to its amount.`,
      });
    }
    const invoices = await Promise.all(applications.map((a) => this.invoicesService.getEntity(schoolId, a.invoiceId, context, client)));
    this.assertBillCanTake(payment, () => assertSplitStillFits(applications, invoices));
    const invoiceById = new Map(invoices.map((inv) => [inv.invoiceId, inv]));
    const orderedStudentIds = [...new Set(applications.map((a) => invoiceById.get(a.invoiceId)!.studentId))];
    const accounts = await Promise.all(
      orderedStudentIds.map((studentId) =>
        this.dynamoDBClient.getItem<BillingAccountEntity>(client, context.tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId)),
      ),
    );
    for (const [i, studentId] of orderedStudentIds.entries()) {
      if (!accounts[i]) {
        throw new NotFoundException({
          code: FinanceErrors.ACCOUNT_NOT_FOUND,
          message: `Billing account for student ${studentId} at school ${schoolId} not found`,
        });
      }
    }

    const now = new Date().toISOString();
    const receiptNumber = await this.sequenceService.nextReceiptNumber(
      client, context.tenantId, schoolId, undefined, receiptDay ?? await schoolToday(this.identityClient, context),
    );
    const tableName = this.dynamoDBClient.getTableName();
    let paymentUpdateExpr =
      'SET #status = :newStatus, paidAt = :now, receiptNumber = :receipt, updatedAt = :now, #v = #v + :one, gsi1sk = :newGsi1sk, gsi3pk = :gsi3pk, gsi3sk = :gsi3sk';
    const paymentExprValues: Record<string, unknown> = {
      ':newStatus': 'completed',
      ':pending': 'pending',
      ':now': now,
      ':receipt': receiptNumber,
      ':gsi3pk': GSIKeyBuilder.invoiceLookup(context.tenantId, schoolId),
      ':gsi3sk': GSIKeyBuilder.receiptNumber(receiptNumber),
      ':one': 1,
      ':currentVersion': payment.version,
      ':newGsi1sk': GSIKeyBuilder.entitySort('PAYMENT', `completed#${now}`),
    };
    if (gatewayTransactionId) {
      paymentUpdateExpr += ', gatewayTransactionId = :gtxId';
      paymentExprValues[':gtxId'] = gatewayTransactionId;
    }
    const transactItems: Parameters<DynamoDBClientService['transactWrite']>[1] = [
      {
        Update: {
          TableName: tableName,
          Key: { tenantId: payment.tenantId, entityKey: payment.entityKey },
          UpdateExpression: paymentUpdateExpr,
          ExpressionAttributeValues: paymentExprValues,
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ConditionExpression: '#v = :currentVersion AND #status = :pending',
        },
      },
    ];
    for (const app of applications) {
      transactItems.push(this.invoicesService.buildApplyPaymentTransactItem(invoiceById.get(app.invoiceId)!, app.amount, context).item);
    }
    const ledgerEntryIds: string[] = [];
    for (const [i, studentId] of orderedStudentIds.entries()) {
      const composite = await this.studentAccountsService.buildCompositeLedgerTransactItems(
        accounts[i]!,
        applications
          .filter((a) => invoiceById.get(a.invoiceId)!.studentId === studentId)
          .map((a) => ({
            entryType: 'payment' as const,
            referenceId: payment.paymentId,
            description: `Payment ${receiptNumber} via ${gatewayDisplayName(payment.gateway)} · invoice ${invoiceById.get(a.invoiceId)!.invoiceNumber}`,
            debit: 0,
            credit: a.amount,
          })),
        context,
      );
      transactItems.push(...composite.items);
      ledgerEntryIds.push(...composite.ledgerEntries.map((le) => le.entryId));
    }
    for (const studentId of orderedStudentIds) {
      const own = applications.filter((a) => invoiceById.get(a.invoiceId)!.studentId === studentId);
      transactItems.push(buildAuditPut(tableName, context.tenantId, {
        action: 'payment.completed',
        subjectType: 'PAYMENT',
        subjectId: payment.paymentId,
        schoolId,
        studentId,
        amount: sumMoney(own, (a) => a.amount),
        refs: { invoiceIds: own.map((a) => a.invoiceId), receiptNumber, gatewayTransactionId },
        before: { status: payment.status },
        after: { status: 'completed', gateway: payment.gateway, paymentAmount: payment.amount },
      }, context));
    }
    this.assertTransactItemLimit(transactItems.length, 'This payment');

    try {
      await this.dynamoDBClient.transactWrite(client, transactItems);
    } catch (err: any) {
      if ((err?.name ?? '') !== 'TransactionCanceledException') throw err;
      const current = await this.dynamoDBClient.getItem<PaymentEntity>(client, context.tenantId, payment.entityKey);
      if (current && current.status !== 'pending') return current;
      const reasons = (err?.CancellationReasons as { Code?: string }[] | undefined) ?? [];
      this.logger.warn({
        action: 'payment.multi_complete_transaction_cancelled',
        schoolId,
        paymentId: payment.paymentId,
        detail: reasons.map((r, i) => `op_${i}=${r?.Code ?? 'OK'}`).join(', '),
      });
      throw new ConflictException({
        code: FinanceErrors.CONCURRENT_UPDATE,
        message: 'Payment completion rolled back due to concurrent modification. Please retry.',
      });
    }

    this.logger.log({
      action: 'payment.completed',
      multiBill: true,
      paymentId: payment.paymentId,
      schoolId,
      amount: payment.amount,
      gateway: payment.gateway,
      receiptNumber,
      gatewayTransactionId,
      applications: applications.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount })),
      ledgerEntryIds,
    });
    await this.eventsService.publishPaymentCompleted(
      context.tenantId,
      schoolId,
      payment.paymentId,
      null,
      payment.amount,
      payment.gateway,
    ).catch(err => this.logger.error(`Failed to publish PaymentCompleted: ${err.message}`));

    return {
      ...payment,
      status: 'completed',
      paidAt: now,
      receiptNumber,
      version: payment.version + 1,
      ...(gatewayTransactionId ? { gatewayTransactionId } : {}),
      gsi1sk: GSIKeyBuilder.entitySort('PAYMENT', `completed#${now}`),
      updatedAt: now,
    };
  }

  /**
   * Mark a pending payment as failed.
   */
  private async failPayment(
    payment: PaymentEntity,
    reason: string | undefined,
    context: RequestContext,
  ): Promise<VerifyPaymentResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    await this.dynamoDBClient.updateItem<PaymentEntity>(
      client,
      context.tenantId,
      payment.entityKey,
      'SET #status = :newStatus, updatedAt = :now, metadata.failureReason = :reason, gsi1sk = :gsi1sk, #v = #v + :one',
      {
        ':newStatus': 'failed',
        ':gsi1sk': GSIKeyBuilder.entitySort('PAYMENT', `failed#${now}`),
        ':pending': 'pending',
        ':now': now,
        ':reason': reason || 'Payment verification failed',
        ':one': 1,
        ':currentVersion': payment.version,
      },
      '#v = :currentVersion AND #status = :pending',
      { '#status': 'status', '#v': 'version' },
    );

    const paymentDto = paymentEntityToDto({ ...payment, status: 'failed' });

    return {
      payment: paymentDto,
      ...(await this.verifyInvoiceSummaries(payment, context)),
      receipt: null,
      status: 'failed',
    };
  }

  /**
   * The bill figures a verify answer carries. A several-bill payment (#2366)
   * answers one entry per bill in `applications` order, `invoice` being the
   * first; a single-bill payment answers `invoice` alone, as before.
   */
  private async verifyInvoiceSummaries(
    payment: PaymentEntity,
    context: RequestContext,
  ): Promise<Pick<VerifyPaymentResponse, 'invoice' | 'invoices'>> {
    const summary = (invoice: { id: string; invoiceNumber: string; status: string; amountDue: number; grandTotal: number }) => ({
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
      amountDue: invoice.amountDue,
      grandTotal: invoice.grandTotal,
    });
    if (payment.invoiceId) {
      return { invoice: summary(await this.invoicesService.get(payment.schoolId, payment.invoiceId, context)) };
    }
    const invoiceIds = (payment.applications ?? [])
      .filter((a): a is Extract<PaymentApplication, { targetType: 'invoice' }> => a.targetType === 'invoice')
      .map((a) => a.invoiceId);
    if (invoiceIds.length === 0) {
      throw new NotFoundException(`Payment ${payment.paymentId} names no invoice`);
    }
    const invoices = (await Promise.all(invoiceIds.map((id) => this.invoicesService.get(payment.schoolId, id, context)))).map(summary);
    return { invoice: invoices[0], invoices };
  }

  async voidPayment(
    schoolId: string,
    paymentId: string,
    reason: string,
    context: RequestContext,
  ): Promise<Payment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.payment(schoolId, paymentId);

    const existing = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) throw new NotFoundException({ code: FinanceErrors.PAYMENT_NOT_FOUND, message: `Payment ${paymentId} not found` });

    if (existing.status !== 'completed') {
      throw new BadRequestException({ code: FinanceErrors.PAYMENT_VOID_NOT_COMPLETED, message: `Cannot void a ${existing.status} payment` });
    }
    if (await moneyRulesOn(context)) {
      const standing = await moneyStanding(this.identityClient, schoolId, context);
      if (standing !== 'asker' || (await this.isPastDayClose(client, schoolId, existing, context))) {
        await actDirectly(this.identityClient, schoolId, context, 'payment_void');
      }
    }

    this.logger.log({
      action: 'payment.voiding',
      paymentId,
      schoolId,
      invoiceId: existing.invoiceId,
      amount: existing.amount,
      reason,
    });

    // Every void is ONE transaction: the payment's status, each invoice it
    // paid, the reversing ledger entries and the opening-balance counter move
    // together or not at all. A payment written before `applications` existed
    // paid exactly one invoice in full.
    const { invoiceLegs, openingLegs } = reversalLegsOf(existing);
    return this.voidAtomically(schoolId, existing, invoiceLegs, openingLegs, reason, context);
  }

  /**
   * #2357 — a payment is past the day's close once its school-local day has
   * ended, or once the cashier who took it closed their drawer for that day.
   */
  async isPastDayClose(client: any, schoolId: string, payment: PaymentEntity, context: RequestContext): Promise<boolean> {
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    const taken = payment.paidAt || payment.createdAt;
    if (Number.isNaN(Date.parse(taken))) return true;
    const day = schoolDayOfStored(taken, timeZone);
    if (day < localIsoDate(timeZone)) return true;
    if (!payment.createdBy) return false;
    const close = await this.dynamoDBClient.getItem(client, context.tenantId, drawerCloseKey(schoolId, day, payment.createdBy));
    return !!close;
  }

  /** #2357 — the refund route that skips the request: the principal only, while finMoneyApprovals is on. */
  async refundDirectly(
    schoolId: string,
    paymentId: string,
    dto: CreateRefundWithModeDto,
    context: RequestContext,
  ): Promise<Payment> {
    const rules = await moneyRulesOn(context);
    if (!rules && (dto.bills || dto.returnMethod)) {
      throw new NotFoundException({ code: FinanceErrors.FEATURE_DISABLED, message: 'Cannot find resource', params: { flag: 'finMoneyApprovals' } });
    }
    if (rules) {
      await actDirectly(this.identityClient, schoolId, context, 'refund');
      await this.assertNoOpenRefundRequest(schoolId, paymentId, context);
    }
    if (dto.bills) this.assertDirectBills(dto);
    return this.refund(schoolId, paymentId, dto, context, { invoiceLegs: dto.bills });
  }

  /** #2672 — the shape a refund request holds its bills to; what each bill has left is checked with the legs. */
  private assertDirectBills(dto: CreateRefundWithModeDto): void {
    const bills = dto.bills!;
    const problem = !dto.returnMethod
      ? 'Say how the money goes back.'
      : new Set(bills.map(b => b.invoiceId)).size !== bills.length
        ? 'Each bill appears once.'
        : cmpMoney(dto.amount, sumMoney(bills, b => b.amount)) !== 0
          ? 'The amount must equal the bills added up.'
          : null;
    if (problem) throw new BadRequestException({ code: FinanceErrors.REFUND_REQUEST_SHAPE_INVALID, message: problem });
  }

  /** #655 — money a request is open for goes back by completing the request, not beside it. */
  private async assertNoOpenRefundRequest(schoolId: string, paymentId: string, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const open = new Set(['pending_approval', 'approved', 'processing']);
    const { items } = await queryGSIMatches<RefundRequestEntity>(
      this.dynamoDBClient, client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      {
        skPrefix: 'REFUND#',
        match: (r) => r.entityType === 'REFUND_REQUEST' && r.schoolId === schoolId && r.paymentId === paymentId && open.has(r.status),
        limit: 1,
      },
    );
    if (items.length) {
      throw new ConflictException({
        code: FinanceErrors.REFUND_REQUEST_OPEN,
        message: 'A refund request is open on this payment. Complete, decline or withdraw it first.',
        params: { refundRequestId: items[0].refundId },
      });
    }
  }

  /**
   * #1505 — the bank's answer on a cheque. `cleared` marks it paid; `bounced`
   * reverses it through the void path (invoice, ledger and opening-balance
   * counter in one transaction) and records the reason. Needs `finCheques` on
   * (the route's flag guard); a cheque is settled once and not reopened.
   */
  async setChequeClearance(
    schoolId: string,
    paymentId: string,
    dto: SetChequeClearanceDto,
    context: RequestContext,
  ): Promise<Payment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, paymentId),
    );
    if (!existing) throw new NotFoundException({ code: FinanceErrors.PAYMENT_NOT_FOUND, message: `Payment ${paymentId} not found` });
    if (existing.gateway !== 'cheque') {
      throw new BadRequestException({ code: FinanceErrors.PAYMENT_NOT_A_CHEQUE, message: 'Only a cheque payment has a clearance.' });
    }
    if (existing.clearance === 'cleared' || existing.clearance === 'bounced') {
      throw new ConflictException({
        code: FinanceErrors.CHEQUE_ALREADY_SETTLED,
        message: `This cheque is already ${existing.clearance}.`,
        params: { clearance: existing.clearance },
      });
    }
    if (existing.status !== 'completed') {
      throw new BadRequestException({ code: FinanceErrors.PAYMENT_VOID_NOT_COMPLETED, message: `A ${existing.status} payment has no clearance to set` });
    }

    if (dto.outcome === 'bounced') {
      if (await moneyRulesOn(context)) {
        const standing = await moneyStanding(this.identityClient, schoolId, context);
        if (standing !== 'asker' || (await this.isPastDayClose(client, schoolId, existing, context))) {
          await actDirectly(this.identityClient, schoolId, context, 'cheque_bounce');
        }
      }
      const { invoiceLegs, openingLegs } = reversalLegsOf(existing);
      return this.voidAtomically(schoolId, existing, invoiceLegs, openingLegs, dto.reason!, context, true);
    }

    const now = new Date().toISOString();
    await this.dynamoDBClient.updateItemWithAudit(
      client,
      context.tenantId,
      existing.entityKey,
      'SET clearance = :cleared, clearanceAt = :now, clearanceBy = :by, updatedAt = :now, #v = #v + :one',
      { ':cleared': 'cleared', ':now': now, ':by': context.userId, ':one': 1, ':currentVersion': existing.version },
      '#v = :currentVersion',
      { '#v': 'version' },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'payment.cheque_cleared',
        subjectType: 'PAYMENT',
        subjectId: existing.paymentId,
        schoolId,
        ...(existing.studentId ? { studentId: existing.studentId } : {}),
        amount: existing.amount,
        refs: { receiptNumber: existing.receiptNumber ?? undefined },
        before: { clearance: existing.clearance ?? null },
        after: { clearance: 'cleared' },
      }, context),
    );
    return paymentEntityToDto({
      ...existing,
      clearance: 'cleared',
      clearanceAt: now,
      clearanceBy: context.userId,
      version: existing.version + 1,
      updatedAt: now,
    });
  }

  /**
   * Void a payment in ONE TransactWriteItems:
   *   [0]      payment Update → status 'cancelled' (version-conditioned)
   *   [1..N]   per-invoice restore (buildReversePaymentTransactItem), in
   *            application order
   *   [N+1..]  per affected account: one reversing 'adjustment' ledger Put per
   *            leg, then the account Update
   *
   * The reversal is a NEGATIVE CREDIT, not a debit: `totalPaid` is Σ(credit),
   * so a debit would restore `balance` while leaving `totalPaid` inflated by
   * every payment ever voided (#502 A3).
   *
   * An opening-balance leg also lowers `openingBalanceSettled`, in the same
   * account Update, so the remaining previous balance returns with the money.
   */
  private async voidAtomically(
    schoolId: string,
    existing: PaymentEntity,
    invoiceLegs: InvoiceLeg[],
    openingLegs: OpeningLeg[],
    reason: string,
    context: RequestContext,
    bounce = false,
  ): Promise<Payment> {
    if (invoiceLegs.length === 0 && openingLegs.length === 0) {
      throw new BadRequestException({
        code: FinanceErrors.NO_ALLOCATABLE_TARGETS,
        message: `Payment ${existing.paymentId} records nothing it was applied to, so there is nothing to reverse.`,
      });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    for (const leg of openingLegs) {
      if (!leg.studentId) {
        throw new ConflictException({
          code: FinanceErrors.ACCOUNT_NOT_FOUND,
          message: `Payment ${existing.paymentId} settled previous dues but does not record whose.`,
        });
      }
    }

    const reversal = await this.buildPaymentReversalItems(
      schoolId,
      existing,
      invoiceLegs,
      openingLegs,
      {
        entryType: 'adjustment',
        referenceId: existing.paymentId,
        describe: target => `Payment ${existing.receiptNumber} voided: ${reason} · ${target}`,
      },
      context,
      undefined,
      { restoreDiscounts: true },
    );
    const orderedStudentIds = reversal.studentIds;

    const transactItems: Parameters<DynamoDBClientService['transactWrite']>[1] = [
      {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: existing.tenantId, entityKey: existing.entityKey },
          UpdateExpression:
            'SET #status = :newStatus, updatedAt = :now, metadata.voidReason = :reason, metadata.voidedAt = :now, #v = #v + :one, gsi1sk = :newGsi1sk'
            + (bounce ? ', clearance = :bounced, clearanceAt = :now, clearanceBy = :by, bounceReason = :reason' : ''),
          ExpressionAttributeValues: {
            ':newStatus': 'cancelled',
            ':now': now,
            ':reason': reason,
            ':one': 1,
            ':currentVersion': existing.version,
            ':newGsi1sk': GSIKeyBuilder.entitySort('PAYMENT', `cancelled#${now}`),
            ...(bounce ? { ':bounced': 'bounced', ':by': context.userId } : {}),
          },
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ConditionExpression: '#v = :currentVersion',
        },
      },
      ...reversal.items,
      this.reversalAuditPut(bounce ? 'payment.cheque_bounced' : 'payment.voided', schoolId, existing, reversal.shares, {
        reason,
        refs: { receiptNumber: existing.receiptNumber ?? undefined },
        before: { status: existing.status },
        after: {
          status: 'cancelled',
          ...(bounce ? { clearance: 'bounced' } : {}),
          ...(reversal.discountsRestored.length > 0 ? { discountsRestored: reversal.discountsRestored } : {}),
        },
      }, context),
    ];
    this.assertTransactItemLimit(transactItems.length, `Voiding payment ${existing.paymentId}`);

    try {
      await this.dynamoDBClient.transactWrite(client, transactItems);
    } catch (err: any) {
      if ((err?.name ?? '') === 'TransactionCanceledException') {
        const reasons = (err?.CancellationReasons as { Code?: string }[] | undefined) ?? [];
        const detail = reasons.map((r, i) => `op_${i}=${r?.Code ?? 'OK'}`).join(', ');
        this.logger.warn({
          action: 'payment.void_cancelled',
          paymentId: existing.paymentId,
          schoolId,
          detail,
        });
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: `Void rolled back: nothing was changed. Reasons: ${detail}. Please retry.`,
        });
      }
      throw err;
    }

    this.logger.log({
      action: 'payment.voided',
      paymentId: existing.paymentId,
      schoolId,
      familyId: existing.familyId,
      reversedInvoiceIds: invoiceLegs.map(a => a.invoiceId),
      openingBalanceReversed: openingLegs.reduce((sum, l) => sum + l.amount, 0),
      accounts: orderedStudentIds,
      amount: existing.amount,
    });

    return paymentEntityToDto({
      ...existing,
      status: 'cancelled',
      metadata: { ...existing.metadata, voidReason: reason },
      ...(bounce ? { clearance: 'bounced' as const, clearanceAt: now, clearanceBy: context.userId, bounceReason: reason } : {}),
      version: existing.version + 1,
      updatedAt: now,
    });
  }

  /**
   * The items that give a payment's money back, shared by void and refund:
   *   [0..N)   per-invoice restore (buildReversePaymentTransactItem), in leg
   *            order
   *   [N..]    per affected account: its ledger Puts, then the account Update
   *
   * Each leg is reversed with a NEGATIVE CREDIT, not a debit: `totalPaid` is
   * Σ(credit), so a debit would restore `balance` while leaving `totalPaid`
   * inflated by every payment ever reversed (#502 A3).
   *
   * A leg on a cancelled or written-off invoice also posts a NEGATIVE DEBIT
   * for the same amount against that invoice. The restore leaves such an
   * invoice closed (#502 A2), so without it the reversal would raise the
   * family's balance for a charge no invoice shows any more.
   *
   * A previous-balance leg lowers `openingBalanceSettled` in the same account
   * Update, so the remaining previous balance returns with the money.
   */
  private async buildPaymentReversalItems(
    schoolId: string,
    existing: PaymentEntity,
    invoiceLegs: InvoiceLeg[],
    openingLegs: OpeningLeg[],
    ledger: {
      entryType: 'adjustment' | 'refund';
      referenceId: string;
      describe: (target: string) => string;
    },
    context: RequestContext,
    chargeAdjustment?: InvoiceAdjustment,
    opts: { restoreDiscounts?: boolean } = {},
  ): Promise<{
    items: Parameters<DynamoDBClientService['transactWrite']>[1];
    studentIds: string[];
    shares: { studentId: string; amount: number; invoiceIds: string[] }[];
    adjusted?: { invoice: InvoiceEntity; newStatus: string; newAmountDue: number; newAmountCredited: number };
    discountsRestored: { invoiceId: string; restored: number }[];
  }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // #1484 — a void also takes back the discounts the payment gave, including
    // on invoices it put no money on. A refund returns money only.
    const legIds = new Set(invoiceLegs.map(a => a.invoiceId));
    const discountOnlyIds = opts.restoreDiscounts
      ? [...new Set((existing.discounts ?? []).map(d => d.invoiceId))].filter(id => !legIds.has(id))
      : [];
    const fetched = invoiceLegs.length + discountOnlyIds.length > 0
      ? await this.getTargetInvoiceEntities(schoolId, [...invoiceLegs.map(a => a.invoiceId), ...discountOnlyIds], context)
      : [];
    const targets = fetched.filter(t => legIds.has(t.invoiceId));
    if (targets.some(t => t.status === 'written_off')) {
      await assertConcessionApprover(this.identityClient, schoolId, context, 'reversal_on_written_off');
    }
    const targetById = new Map(fetched.map(t => [t.invoiceId, t]));
    // A closed invoice keeps its discount (#502 A2), so it needs no write.
    const discountOnlyTargets = fetched.filter(t => !legIds.has(t.invoiceId) && t.status !== 'cancelled' && t.status !== 'written_off');
    const discountsOf = opts.restoreDiscounts ? existing.paymentId : undefined;
    const restoredById = new Map<string, number>();

    const openingByStudentId = new Map<string, number>();
    for (const leg of openingLegs) {
      const studentId = leg.studentId!;
      openingByStudentId.set(studentId, (openingByStudentId.get(studentId) ?? 0) + leg.amount);
    }

    const studentIds = [...new Set([
      ...targets.map(t => t.studentId),
      ...discountOnlyTargets.map(t => t.studentId),
      ...openingByStudentId.keys(),
    ])];
    const accounts = await Promise.all(
      studentIds.map(studentId =>
        this.dynamoDBClient.getItem<BillingAccountEntity>(
          client,
          context.tenantId,
          EntityKeyBuilder.billingAccount(schoolId, studentId),
        ),
      ),
    );

    const items: Parameters<DynamoDBClientService['transactWrite']>[1] = [];
    let adjusted: { invoice: InvoiceEntity; newStatus: string; newAmountDue: number; newAmountCredited: number } | undefined;
    for (const leg of invoiceLegs) {
      const invoice = targetById.get(leg.invoiceId)!;
      if (!chargeAdjustment) {
        const reverse = this.invoicesService.buildReversePaymentTransactItem(
          invoice, leg.amount, context, ...(discountsOf ? [{ counterDiscountsOf: discountsOf }] : []),
        );
        items.push(reverse.item);
        if (reverse.discountRestored > 0) restoredById.set(invoice.invoiceId, reverse.discountRestored);
        continue;
      }
      // FIN-5.7 — the charge comes down by what is handed back, so the
      // invoice owes what it owed before: one Update, not a reversal.
      if (!ADJUSTABLE_BY_REFUND.has(invoice.status) || cmpMoney(leg.amount, invoice.amountPaid) > 0) {
        throw new BadRequestException({
          code: FinanceErrors.INVOICE_NOT_ADJUSTABLE,
          message:
            `Invoice ${invoice.invoiceNumber} is ${invoice.status} with ${invoice.amountPaid} paid, so its charge `
            + `cannot be lowered by ${leg.amount}. Refund without lowering the charge instead.`,
          params: { status: invoice.status, amountPaid: invoice.amountPaid, amount: leg.amount },
        });
      }
      const credit = this.invoicesService.buildChargeCreditTransactItem(invoice, chargeAdjustment, context, {
        paidReduction: leg.amount,
      });
      items.push(credit.item);
      adjusted = { invoice, newStatus: credit.newStatus, newAmountDue: credit.newAmountDue, newAmountCredited: credit.newAmountCredited };
    }
    for (const invoice of discountOnlyTargets) {
      const reverse = this.invoicesService.buildReversePaymentTransactItem(invoice, 0, context, { counterDiscountsOf: discountsOf });
      if (reverse.discountRestored <= 0) continue;
      items.push(reverse.item);
      restoredById.set(invoice.invoiceId, reverse.discountRestored);
    }

    for (const [index, studentId] of studentIds.entries()) {
      const account = accounts[index];
      if (!account) {
        throw new NotFoundException({
          code: FinanceErrors.ACCOUNT_NOT_FOUND,
          message: `Billing account for student ${studentId} at school ${schoolId} not found`,
        });
      }

      const entries: Parameters<StudentAccountsService['buildCompositeLedgerTransactItems']>[1][number][] = [];
      for (const [invoiceId, restored] of restoredById) {
        const invoice = targetById.get(invoiceId)!;
        if (invoice.studentId !== studentId) continue;
        entries.push({
          entryType: 'discount',
          referenceId: ledger.referenceId,
          description: `Discount on invoice ${invoice.invoiceNumber} taken back: payment ${existing.receiptNumber} voided`,
          debit: restored,
          credit: 0,
          metadata: { invoiceId, reversesPaymentId: existing.paymentId },
        });
      }
      for (const leg of invoiceLegs) {
        const invoice = targetById.get(leg.invoiceId)!;
        if (invoice.studentId !== studentId) continue;
        entries.push({
          entryType: ledger.entryType,
          referenceId: ledger.referenceId,
          description: ledger.describe(`invoice ${invoice.invoiceNumber}`),
          debit: 0,
          credit: -leg.amount,
        });
        if (chargeAdjustment) {
          entries.push({
            entryType: 'adjustment',
            referenceId: invoice.invoiceId,
            description: `Charge on invoice ${invoice.invoiceNumber} lowered with the refund: ${chargeAdjustment.reason}`,
            debit: -leg.amount,
            credit: 0,
          });
        }
        if (invoice.status === 'cancelled' || invoice.status === 'written_off') {
          entries.push({
            entryType: invoice.status === 'written_off' ? 'write_off' : 'adjustment',
            referenceId: invoice.invoiceId,
            description:
              `Invoice ${invoice.invoiceNumber} is ${invoice.status === 'written_off' ? 'written off' : 'cancelled'}: `
              + `the amount returned from payment ${existing.receiptNumber} is not owed again`,
            debit: -leg.amount,
            credit: 0,
          });
        }
      }
      const openingReversal = openingByStudentId.get(studentId) ?? 0;
      if (openingReversal > 0) {
        entries.push({
          entryType: ledger.entryType,
          referenceId: ledger.referenceId,
          description: ledger.describe('previous dues'),
          debit: 0,
          credit: -openingReversal,
        });
      }

      // A student whose only invoice here had no discount left to restore.
      if (entries.length === 0) continue;
      const composite = await this.studentAccountsService.buildCompositeLedgerTransactItems(account, entries, context);
      if (openingReversal > 0) {
        const accountUpdate = composite.items[composite.items.length - 1].Update!;
        accountUpdate.UpdateExpression += ', openingBalanceSettled = openingBalanceSettled - :openingReversal';
        accountUpdate.ExpressionAttributeValues = {
          ...accountUpdate.ExpressionAttributeValues,
          ':openingReversal': openingReversal,
        };
        // Refuses rather than clamps: a counter already below this amount
        // means a double reversal or a corrupted counter, and hiding that
        // would understate what the family still owes.
        accountUpdate.ConditionExpression += ' AND openingBalanceSettled >= :openingReversal';
      }
      items.push(...composite.items);
    }

    const shares = studentIds.map(studentId => {
      const legs = invoiceLegs.filter(leg => targetById.get(leg.invoiceId)!.studentId === studentId);
      return {
        studentId,
        amount: addMoney(...legs.map(leg => leg.amount), openingByStudentId.get(studentId) ?? 0),
        invoiceIds: legs.map(leg => leg.invoiceId),
      };
    });

    return {
      items,
      studentIds,
      shares,
      adjusted,
      discountsRestored: [...restoredById].map(([invoiceId, restored]) => ({ invoiceId, restored })),
    };
  }

  /**
   * One audit row per reversal, not one per student: a 20-student payment's
   * void or refund must still fit in one 100-item transaction. Each student's
   * share is kept in `after.shares`; a single-student reversal also carries
   * the studentId, so it appears in that student's audit feed.
   */
  private reversalAuditPut(
    action: 'payment.voided' | 'payment.refunded' | 'payment.cheque_bounced',
    schoolId: string,
    payment: PaymentEntity,
    shares: { studentId: string; amount: number; invoiceIds: string[] }[],
    detail: {
      reason?: string;
      refs: Record<string, string | undefined>;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    },
    context: RequestContext,
  ) {
    return buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
      action,
      subjectType: 'PAYMENT',
      subjectId: payment.paymentId,
      schoolId,
      ...(shares.length === 1 ? { studentId: shares[0].studentId } : {}),
      reason: detail.reason,
      amount: addMoney(...shares.map(share => share.amount)),
      refs: {
        ...detail.refs,
        invoiceIds: shares.flatMap(share => share.invoiceIds),
        studentIds: shares.map(share => share.studentId),
      },
      before: detail.before,
      after: { ...detail.after, shares: shares.map(({ studentId, amount }) => ({ studentId, amount })) },
    }, context);
  }

  /**
   * #1484 — a request that discounts fee lines needs the switch on and a
   * concession approver (TenantAdmin or Principal), checked once.
   */
  private async assertCounterDiscountsAllowed(schoolId: string, dto: RecordManualPaymentDto, context: RequestContext): Promise<boolean> {
    const discounted = dto.discounts !== undefined
      || (dto.applications ?? []).some(a => 'invoiceId' in a && a.discounts !== undefined);
    if (!discounted) return false;
    if (!(await financeSwitchOn('finCounterDiscounts', context.tenantId))) {
      throw new NotFoundException({
        code: FinanceErrors.COUNTER_DISCOUNTS_DISABLED,
        message: 'Discounts while taking a payment are not enabled.',
      });
    }
    if (!dto.idempotencyKey) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: 'idempotencyKey is required when the payment carries a discount.',
      });
    }
    await assertConcessionApprover(this.identityClient, schoolId, context, 'counter_discount');
    return true;
  }

  /** #1484 — plans one invoice's counter discounts; the payment id is filled in once the payment exists. */
  private planDiscount(
    invoice: InvoiceEntity,
    entry: { discounts?: { lineItemId: string; amount: number }[]; discountReason?: string },
    context: RequestContext,
    at: string,
  ): CounterDiscountPlan | undefined {
    if (!entry.discounts) return undefined;
    if (!entry.discountReason) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message: 'discountReason is required with discounts.',
      });
    }
    return planCounterDiscount(invoice, entry.discounts, entry.discountReason, { paymentId: '', userId: context.userId, at });
  }

  /** What the invoice owes once `plan` is applied, before any money. */
  private dueAfterDiscount(invoice: InvoiceEntity, plan: CounterDiscountPlan | undefined): number {
    return plan ? invoiceAmountDue(plan.grandTotal, invoice.amountPaid, invoiceAmountCredited(invoice)) : invoice.amountDue;
  }

  private bindDiscountsToPayment(payment: PaymentEntity, plans: CounterDiscountPlan[]): void {
    if (plans.length === 0) return;
    for (const plan of plans) for (const entry of plan.entries) entry.paymentId = payment.paymentId;
    payment.discounts = plans.flatMap(plan => plan.paymentDiscounts);
    const paid = new Set((payment.applications ?? []).flatMap(a => (a.targetType === 'invoice' ? [a.invoiceId] : [])));
    const discountOnly = plans.map(plan => plan.invoiceId).filter(id => !paid.has(id));
    if (discountOnly.length > 0) payment.discountInvoiceIds = discountOnly;
  }

  /** #1484 — the ledger row a counter discount writes: a negative debit, not money received. */
  private discountLedgerInput(payment: PaymentEntity, invoice: InvoiceEntity, plan: CounterDiscountPlan, context: RequestContext) {
    const reason = plan.entries[0]?.reason ?? '';
    return {
      entryType: 'discount' as const,
      referenceId: payment.paymentId,
      description: `Discount on invoice ${invoice.invoiceNumber} with payment ${payment.receiptNumber}: ${reason}`,
      debit: -plan.reduction,
      credit: 0,
      metadata: {
        invoiceId: invoice.invoiceId,
        lines: plan.paymentDiscounts.map(d => ({ lineItemId: d.lineItemId, amount: d.amount, reduction: d.reduction })),
        reason,
        grantedBy: context.userId,
      },
    };
  }

  /** #1484 — one audit row per payment for every invoice it discounted. */
  private discountAuditPut(
    schoolId: string,
    payment: PaymentEntity,
    discounted: { invoice: InvoiceEntity; plan: CounterDiscountPlan; newAmountDue: number }[],
    context: RequestContext,
  ) {
    const students = [...new Set(discounted.map(d => d.invoice.studentId))];
    return buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
      action: 'invoice.discounted_at_payment',
      subjectType: 'PAYMENT',
      subjectId: payment.paymentId,
      schoolId,
      ...(students.length === 1 ? { studentId: students[0] } : {}),
      reason: discounted[0]?.plan.entries[0]?.reason,
      amount: addMoney(...discounted.map(d => d.plan.reduction)),
      refs: {
        invoiceIds: discounted.map(d => d.invoice.invoiceId),
        receiptNumber: payment.receiptNumber ?? undefined,
      },
      after: {
        invoices: discounted.map(d => ({
          invoiceId: d.invoice.invoiceId,
          invoiceNumber: d.invoice.invoiceNumber,
          before: { grandTotal: d.invoice.grandTotal, amountDue: d.invoice.amountDue, status: d.invoice.status },
          after: { grandTotal: d.plan.grandTotal, amountDue: d.newAmountDue },
          lines: d.plan.paymentDiscounts.map(l => ({ lineItemId: l.lineItemId, amount: l.amount, reduction: l.reduction })),
        })),
      },
    }, context);
  }

  /**
   * #1484 — the most items voiding this payment can need: the payment, each
   * invoice it paid or discounted, per paid invoice its reversal and a
   * possible closed-invoice row, per discounted invoice its restore row,
   * each previous-balance row, each account, and the audit row. Refused at
   * record time so a payment can never become impossible to void.
   */
  private assertVoidFits(counts: { moneyInvoices: number; discountOnlyInvoices: number; discountedInvoices: number; openingLegs: number; accounts: number }): void {
    const worst = 1
      + counts.moneyInvoices + counts.discountOnlyInvoices
      + counts.moneyInvoices * 2
      + counts.discountedInvoices
      + counts.openingLegs
      + counts.accounts
      + 1;
    this.assertTransactItemLimit(worst, 'Voiding this payment later');
  }

  /** One transaction holds at most 100 items; refuse cleanly rather than half-write. */
  private assertTransactItemLimit(count: number, what: string): void {
    if (count > 100) {
      throw new BadRequestException({
        code: FinanceErrors.TRANSACTION_TOO_LARGE,
        message: `${what} touches too many records to change in one step (${count} of at most 100). Contact support.`,
        params: { items: count, limit: 100 },
      });
    }
  }

  /**
   * `options.invoiceLegs` (an approved refund request's bills, #2363, or a
   * direct refund's, #2672) names how much each invoice gets back, so a
   * multi-invoice payment can be refunded in part.
   */
  async refund(
    schoolId: string,
    paymentId: string,
    dto: CreateRefundWithModeDto,
    context: RequestContext,
    options: { invoiceLegs?: Array<{ invoiceId: string; amount: number }>; closes?: RefundRequestClose } = {},
  ): Promise<Payment> {
    const priceReduced = dto.mode === 'price_reduced';
    if (priceReduced && !(await financeSwitchOn('finChargeAdjustments', context.tenantId))) {
      throw new NotFoundException({
        code: FinanceErrors.CHARGE_ADJUSTMENTS_DISABLED,
        message: 'Refunds that lower the charge are not enabled.',
      });
    }
    if (priceReduced) {
      await assertConcessionApprover(this.identityClient, schoolId, context, 'price_reduced_refund');
    }
    // FIN-3.8's gate: the key becomes required only after 7 days with no
    // refund arriving without one, counted from this line.
    if (!dto.idempotencyKey) {
      this.logger.warn({ action: 'refund.no_idempotency_key', paymentId, schoolId, tenantId: context.tenantId });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.payment(schoolId, paymentId);

    const existing = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) throw new NotFoundException({ code: FinanceErrors.PAYMENT_NOT_FOUND, message: `Payment ${paymentId} not found` });

    // FIN-3.6 — before the eligibility checks: a retry of a refund that
    // already emptied the payment must replay, not be refused as ineligible.
    const refundHash = refundRequestHash(paymentId, dto);
    if (dto.idempotencyKey) {
      const replayed = await this.replayRefund(schoolId, dto.idempotencyKey, refundHash, context);
      if (replayed) return replayed;
    }

    if (existing.status !== 'completed' && existing.status !== 'partially_refunded') {
      throw new BadRequestException({ code: FinanceErrors.PAYMENT_REFUND_NOT_ELIGIBLE, message: `Cannot refund a ${existing.status} payment` });
    }

    if (refundWouldStrandMoney(existing)) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED,
        message:
          'This payment settled previous dues and has no invoice of its own, so it cannot be '
          + 'refunded. Void it instead, and record a new payment for any amount that should stand.',
      });
    }

    const existingRefunds = existing.refunds ?? [];
    // FIN-3.11 — in paisa: 50.10 + 50.20 is 100.30, not 100.30000000000001.
    const totalRefunded = sumMoney(existingRefunds, r => (r.status === 'completed' ? r.amount : 0));
    const refundable = subMoney(existing.amount, totalRefunded);
    if (cmpMoney(dto.amount, refundable) > 0) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_REFUND_EXCEEDS_AMOUNT,
        message: `Refund amount (${dto.amount}) exceeds refundable amount (${refundable})`,
        params: { refundAmount: dto.amount, refundableAmount: refundable },
      });
    }

    // Pilot PD.2 hardening (Phase C SPEC-2 fix): split-payment partial
    // refund requires pro-rata math across invoice + opening
    // allocations that is V1.5 scope. V1 supports FULL refunds only on
    // split payments. Operator workaround for partial: void the
    // payment + re-record at the desired amount.
    const isSplitPayment = (existing.applications ?? []).some(a => a.targetType === 'opening_balance');
    if (isSplitPayment && cmpMoney(dto.amount, refundable) < 0) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_REFUND_SPLIT_PARTIAL_UNSUPPORTED,
        message:
          `Partial refund (${dto.amount} of ${existing.amount}) on a split-allocation `
          + `payment is not supported in V1. To refund a portion, void this payment `
          + `and re-record at the desired amount.`,
        params: {
          paymentAmount: existing.amount,
          refundAmount: dto.amount,
          applications: existing.applications,
        },
      });
    }

    // EPIC-FB FB-4.5 — refunds reference the PAYMENT, not a single invoice.
    // For a multi-target family payment V1 supports FULL refunds only
    // (pro-rata partials across N invoices are V1.5 — same policy as the
    // split-payment rule above); the reversal restores EVERY target.
    const refundInvoiceApps = (existing.applications ?? []).filter(
      (a): a is Extract<PaymentApplication, { targetType: 'invoice' }> => a.targetType === 'invoice',
    );
    const isMultiTargetRefund = !existing.invoiceId && refundInvoiceApps.length >= 2;
    const namedLegs = options.invoiceLegs;
    if (namedLegs) this.assertRefundLegs(existing, namedLegs, dto.amount);
    if (isMultiTargetRefund && !namedLegs && cmpMoney(dto.amount, refundable) < 0) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_REFUND_MULTI_TARGET_PARTIAL_UNSUPPORTED,
        message:
          `Partial refund (${dto.amount} of ${existing.amount}) on a multi-invoice family `
          + `payment is not supported in V1. Refund the full amount, or void and re-record.`,
        params: {
          paymentAmount: existing.amount,
          refundAmount: dto.amount,
          applications: existing.applications,
        },
      });
    }

    if (priceReduced && (isSplitPayment || isMultiTargetRefund || !existing.invoiceId)) {
      throw new BadRequestException({
        code: FinanceErrors.REFUND_ADJUSTMENT_SINGLE_INVOICE_ONLY,
        message:
          'Only a payment made against a single invoice can be refunded with its charge lowered. '
          + 'Refund it without lowering the charge, then adjust each invoice.',
      });
    }

    // After a refund that took part of a bill, "the rest" is each bill's
    // remainder, not what the payment first put on it.
    const restLegs = isMultiTargetRefund && !namedLegs && totalRefunded > 0
      ? [...paidPerInvoice(existing)]
          .map(([invoiceId, paid]) => ({ invoiceId, amount: subMoney(paid, refundedFromInvoice(existing, invoiceId)) }))
          .filter(l => l.amount > 0)
      : undefined;

    const refund: RefundData = {
      id: uuid(),
      paymentId: existing.paymentId,
      amount: dto.amount,
      reason: dto.reason,
      status: 'completed',
      refundedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ...(namedLegs ?? restLegs ? { legs: namedLegs ?? restLegs } : {}),
      ...(dto.returnMethod ? { returnMethod: dto.returnMethod } : {}),
      ...(options.closes ? { refundRequestId: options.closes.refundRequestId } : {}),
    };
    const chargeAdjustment: InvoiceAdjustment | undefined = priceReduced
      ? {
          id: uuid(),
          amount: dto.amount,
          reason: dto.reason,
          source: 'refund',
          refId: refund.id,
          createdAt: refund.createdAt,
          createdBy: context.userId,
        }
      : undefined;

    const newRefunds = [...existingRefunds, refund];
    const newTotalRefunded = addMoney(totalRefunded, dto.amount);
    const newStatus = cmpMoney(newTotalRefunded, existing.amount) >= 0 ? 'refunded' : 'partially_refunded';

    this.logger.log({
      action: 'payment.refunding',
      paymentId,
      schoolId,
      hasIdempotencyKey: Boolean(dto.idempotencyKey),
      refundId: refund.id,
      refundAmount: dto.amount,
      totalRefunded: newTotalRefunded,
      newStatus,
    });

    // Every refund is ONE transaction. Without named bills, a payment applied
    // to several invoices or to a previous balance returns all that is left
    // (the guards above); a single-invoice payment returns what was asked.
    const chosenLegs = isSplitPayment ? undefined : namedLegs ?? restLegs;
    const invoiceLegs: InvoiceLeg[] = chosenLegs
      ? chosenLegs.map(l => ({ targetType: 'invoice' as const, invoiceId: l.invoiceId, amount: l.amount }))
      : isMultiTargetRefund || isSplitPayment
      ? refundInvoiceApps
      : [{ targetType: 'invoice', invoiceId: existing.invoiceId, amount: dto.amount }];
    const openingLegs: OpeningLeg[] = (existing.applications ?? [])
      .filter((a): a is Extract<PaymentApplication, { targetType: 'opening_balance' }> => a.targetType === 'opening_balance')
      .map(a => ({ studentId: a.studentId ?? existing.studentId, amount: a.amount }));

    return this.refundAtomically(
      schoolId,
      existing,
      invoiceLegs,
      openingLegs,
      refund,
      newRefunds,
      newStatus,
      context,
      dto.idempotencyKey ? { key: dto.idempotencyKey, hash: refundHash } : undefined,
      chargeAdjustment,
      options.closes,
    );
  }

  /** #2363 — named legs are bills this payment paid, each within what is left on it, adding up to the refund. */
  private assertRefundLegs(existing: PaymentEntity, legs: Array<{ invoiceId: string; amount: number }>, amount: number): void {
    const refuse = (message: string, params: Record<string, unknown> = {}) =>
      new BadRequestException({ code: FinanceErrors.PAYMENT_REFUND_LEGS_INVALID, message, params });
    if (cmpMoney(sumMoney(legs, l => l.amount), amount) !== 0) {
      throw refuse(`The bills named add up to ${sumMoney(legs, l => l.amount)}, not the refund of ${amount}.`);
    }
    const paid = paidPerInvoice(existing);
    for (const leg of legs) {
      const onBill = paid.get(leg.invoiceId);
      if (onBill === undefined) throw refuse(`Invoice ${leg.invoiceId} was not paid by this payment.`, { invoiceId: leg.invoiceId });
      const left = subMoney(onBill, refundedFromInvoice(existing, leg.invoiceId));
      if (cmpMoney(leg.amount, left) > 0) {
        throw refuse(`Only ${Math.max(left, 0)} can still be refunded from this bill.`, { invoiceId: leg.invoiceId, left: Math.max(left, 0) });
      }
    }
  }

  /**
   * Refund in ONE TransactWriteItems: the payment Update (refunds array and
   * status), then the same reversal items a void writes, under the 'refund'
   * entry type.
   */
  private async refundAtomically(
    schoolId: string,
    existing: PaymentEntity,
    invoiceLegs: InvoiceLeg[],
    openingLegs: OpeningLeg[],
    refund: RefundData,
    newRefunds: RefundData[],
    newStatus: string,
    context: RequestContext,
    idempotency?: { key: string; hash: string },
    chargeAdjustment?: InvoiceAdjustment,
    closes?: RefundRequestClose,
  ): Promise<Payment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    for (const leg of openingLegs) {
      if (!leg.studentId) {
        throw new BadRequestException({
          code: FinanceErrors.PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED,
          message:
            `Payment ${existing.paymentId} settled previous dues but does not record whose, `
            + 'so it cannot be refunded.',
        });
      }
    }

    const reversal = await this.buildPaymentReversalItems(
      schoolId,
      existing,
      invoiceLegs,
      openingLegs,
      {
        entryType: 'refund',
        referenceId: refund.id,
        describe: target => `Refund for payment ${existing.receiptNumber}: ${refund.reason} · ${target}`,
      },
      context,
      chargeAdjustment,
    );
    const adjusted = reversal.adjusted;

    const transactItems: Parameters<DynamoDBClientService['transactWrite']>[1] = [
      {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: existing.tenantId, entityKey: existing.entityKey },
          UpdateExpression:
            'SET #status = :newStatus, refunds = :refunds, updatedAt = :now, #v = #v + :one'
            + (closes ? ', refundRequestsClosedPaisa = :closed' : ''),
          ExpressionAttributeValues: {
            ':newStatus': newStatus,
            ':refunds': newRefunds,
            ':now': now,
            ':one': 1,
            ':currentVersion': existing.version,
            ...(closes ? { ':closed': closes.closedPaisa } : {}),
            ...(closes?.closedBeforePaisa !== undefined ? { ':before': closes.closedBeforePaisa } : {}),
          },
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ConditionExpression: !closes
            ? '#v = :currentVersion'
            : closes.closedBeforePaisa !== undefined
              ? '#v = :currentVersion AND refundRequestsClosedPaisa = :before'
              : '#v = :currentVersion AND attribute_not_exists(refundRequestsClosedPaisa)',
        },
      },
      ...reversal.items,
      this.reversalAuditPut('payment.refunded', schoolId, existing, reversal.shares, {
        reason: refund.reason,
        refs: {
          refundId: refund.id,
          receiptNumber: existing.receiptNumber ?? undefined,
          ...(chargeAdjustment ? { adjustmentId: chargeAdjustment.id } : {}),
          ...(closes ? { refundRequestId: closes.refundRequestId } : {}),
        },
        before: { status: existing.status },
        after: {
          status: newStatus,
          ...(chargeAdjustment ? { mode: 'price_reduced' } : {}),
          ...(refund.returnMethod ? { returnMethod: refund.returnMethod } : {}),
        },
      }, context),
      // FIN-5.7 — the invoice's own trail shows its charge coming down.
      ...(adjusted && chargeAdjustment
        ? [buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
            action: 'invoice.charge_adjusted',
            subjectType: 'INVOICE',
            subjectId: adjusted.invoice.invoiceId,
            schoolId,
            studentId: adjusted.invoice.studentId,
            reason: refund.reason,
            amount: chargeAdjustment.amount,
            refs: {
              invoiceNumber: adjusted.invoice.invoiceNumber,
              adjustmentId: chargeAdjustment.id,
              refundId: refund.id,
              paymentId: existing.paymentId,
            },
            before: {
              status: adjusted.invoice.status,
              amountDue: adjusted.invoice.amountDue,
              amountCredited: adjusted.invoice.amountCredited ?? 0,
            },
            // The money is on the payment.refunded row; summing both double-counts it.
            after: {
              status: adjusted.newStatus,
              amountDue: adjusted.newAmountDue,
              amountCredited: adjusted.newAmountCredited,
              derivedFrom: 'payment.refunded',
            },
          }, context)]
        : []),
      ...(closes?.writes ?? []),
    ];
    // FIN-3.6 — the sentinel goes LAST, so its CancellationReasons index is known.
    if (idempotency) {
      transactItems.push({
        Put: {
          TableName: this.dynamoDBClient.getTableName(),
          Item: createRefundIdempotencySentinel(context.tenantId, schoolId, {
            idempotencyKey: idempotency.key,
            paymentId: existing.paymentId,
            refundId: refund.id,
            requestHash: idempotency.hash,
            userId: context.userId,
          }) as unknown as Record<string, unknown>,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
    }
    this.assertTransactItemLimit(transactItems.length, `Refunding payment ${existing.paymentId}`);

    try {
      await this.dynamoDBClient.transactWrite(client, transactItems);
    } catch (err: any) {
      if ((err?.name ?? '') === 'TransactionCanceledException') {
        const reasons = (err?.CancellationReasons as { Code?: string }[] | undefined) ?? [];
        // A concurrent retry with the same key committed first: replay it.
        if (idempotency && reasons[transactItems.length - 1]?.Code === 'ConditionalCheckFailed') {
          const replayed = await this.replayRefund(schoolId, idempotency.key, idempotency.hash, context);
          if (replayed) return replayed;
        }
        const detail = reasons.map((r, i) => `op_${i}=${r?.Code ?? 'OK'}`).join(', ');
        this.logger.warn({
          action: 'payment.refund_cancelled',
          paymentId: existing.paymentId,
          schoolId,
          detail,
        });
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: `Refund rolled back: nothing was changed. Reasons: ${detail}. Please retry.`,
        });
      }
      throw err;
    }

    this.eventsService.publishRefundProcessed(
      context.tenantId,
      schoolId,
      existing.paymentId,
      refund.id,
      refund.amount,
    ).catch(err => this.logger.error(`Failed to publish RefundProcessed: ${err.message}`));

    return paymentEntityToDto({
      ...existing,
      status: newStatus as PaymentEntity['status'],
      refunds: newRefunds,
      version: existing.version + 1,
      updatedAt: now,
    });
  }

  /**
   * FIN-3.3 — a payment cannot be dated after the school's today. "Today"
   * is the tenant's day (regional settings are tenant-level only); an
   * unknown zone falls back to the UTC day, as ledger dates do.
   */
  private async assertPaidDateNotInFuture(paidDate: string | undefined, context: RequestContext): Promise<void> {
    if (!paidDate) return;
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context));
    if (paidDate > today) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_DATE_IN_FUTURE,
        message: `The payment date ${paidDate} is after the school's today (${today}).`,
        params: { paidDate, today },
      });
    }
  }

  /**
   * FIN-3.6 — the response for a refund key already used: the refunded
   * payment as it stands now. The same key for a different refund (another
   * payment, amount or reason) is refused. Null when the key is unused.
   */
  private async replayRefund(
    schoolId: string,
    idempotencyKey: string,
    hash: string,
    context: RequestContext,
  ): Promise<Payment | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sentinel = await this.dynamoDBClient.getItem<RefundIdempotencySentinel>(
      client,
      context.tenantId,
      EntityKeyBuilder.refundIdempotency(schoolId, idempotencyKey),
    );
    if (!sentinel) return null;
    if (sentinel.requestHash !== hash) {
      throw new ConflictException({
        code: FinanceErrors.IDEMPOTENCY_KEY_REUSED,
        message: 'This idempotency key already posted a different refund. Send a new key for a changed refund.',
        params: { paymentId: sentinel.paymentId, refundId: sentinel.refundId },
      });
    }
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, sentinel.paymentId),
    );
    if (!payment) return null;
    this.logger.log({ action: 'payment.refund_idempotent_replay', schoolId, paymentId: sentinel.paymentId, refundId: sentinel.refundId });
    return paymentEntityToDto(payment);
  }

  async reconcilePayment(
    schoolId: string,
    paymentId: string,
    context: RequestContext,
  ): Promise<{ status: string; action: string }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.payment(schoolId, paymentId);

    const existing = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!existing) {
      throw new NotFoundException({ code: FinanceErrors.PAYMENT_NOT_FOUND, message: `Payment ${paymentId} not found` });
    }

    // Already in a terminal state — nothing to reconcile
    if (existing.status === 'completed' || existing.status === 'refunded' || existing.status === 'cancelled') {
      return { status: existing.status, action: 'none' };
    }

    // Check gateway for current status
    if (!this.gatewayRegistry.hasAdapter(existing.gateway)) {
      return { status: existing.status, action: 'no_adapter' };
    }

    const gatewayConfig = await this.gatewayConfigService.getEntity(schoolId, existing.gateway, context);
    const adapter = this.gatewayRegistry.getAdapter(existing.gateway);

    let verifyResult: GatewayVerifyResult;
    try {
      verifyResult = await adapter.verifyPayment(
        { transactionId: existing.gatewaySessionId ?? paymentId, amount: existing.amount, callbackData: providerCallbackData(existing, {}) },
        gatewayConfig,
      );
    } catch (error: any) {
      this.logger.error(`Reconcile gateway error for ${paymentId}: ${error.message}`);
      return { status: existing.status, action: 'gateway_error' };
    }

    if (verifyResult.success && existing.status === 'pending') {
      await this.completePayment(existing, verifyResult.gatewayTransactionId, context);
      return { status: 'completed', action: 'completed' };
    } else if (verifyResult.status === 'failed' && existing.status === 'pending') {
      await this.failPayment(existing, verifyResult.failureReason, context);
      return { status: 'failed', action: 'failed' };
    }

    return { status: existing.status, action: 'none' };
  }

  /**
   * Stream payments as CSV rows for export. Memory-efficient via async generator.
   */
  async *streamPaymentsCsvRows(
    schoolId: string,
    context: RequestContext,
  ): AsyncGenerator<string> {
    yield 'Receipt #,Student,Invoice #,Amount,Gateway,Status,Paid Date,Created Date\n';

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    let lastKey: Record<string, any> | undefined;
    let totalRows = 0;
    const MAX_ROWS = 10000;

    do {
      const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
        client,
        'GSI1',
        gsi1pk,
        'PAYMENT',
        'begins_with',
        undefined,
        undefined,
        undefined,
        100,
        false,
        lastKey,
      );

      const targets = await this.resolveTargets(schoolId, result.items, context);
      for (const [i, entity] of result.items.entries()) {
        if (totalRows >= MAX_ROWS) break;
        const t = targets[i];
        const studentCell = t ? targetSummary(t).studentName ?? '' : '';
        const invoiceCell = t ? csvTargetCell(t) : csvUnresolvedCell(entity);
        yield `${csvCell(entity.receiptNumber || entity.paymentId.slice(0, 8))},${csvCell(studentCell)},${csvCell(invoiceCell)},${entity.amount},${csvCell(entity.gateway)},${csvCell(entity.status)},${csvCell(entity.paidAt || '')},${csvCell(entity.createdAt)}\n`;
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
   * LILI-BUG #501 — a cancelled transaction whose ONLY failed op is the
   * idempotency sentinel means a concurrent (or earlier) attempt with this
   * key already committed. That is not a conflict for the caller to retry,
   * it is the duplicate we were asked to suppress: re-read the winner and
   * replay its response.
   *
   * Returns null when the sentinel is not the failing op, or when the winning
   * payment row cannot be read back — both fall through to the existing 409,
   * which is safe (the operator retries and gets the replay).
   */
  private async replayOnSentinelConflict(
    schoolId: string,
    idempotencyKey: string | undefined,
    labels: string[],
    reasons: { Code?: string; Message?: string }[],
    context: RequestContext,
    requestHash?: string,
  ): Promise<Payment | null> {
    if (!idempotencyKey) return null;

    const sentinelIndex = labels.indexOf('idempotency_sentinel');
    if (sentinelIndex < 0 || reasons[sentinelIndex]?.Code !== 'ConditionalCheckFailed') {
      return null;
    }

    const prior = await this.findByIdempotencyKey(schoolId, idempotencyKey, context, requestHash);
    if (!prior) return null;

    this.logger.log({
      action: 'payment.idempotent_replay',
      schoolId,
      paymentId: prior.paymentId,
      receiptNumber: prior.receiptNumber,
    });
    return this.withCurrentAmountDue(schoolId, this.replayPayment(prior), context);
  }

  /**
   * A replayed payment answers with what the invoice owes NOW (FIN-3.5):
   * the cashier must see the truth, not the figure at the first attempt.
   * A multi-target payment answers per invoice, as the first response did.
   * Best-effort: a failed read leaves the fields out and the client re-reads.
   */
  private async withCurrentAmountDue(schoolId: string, payment: Payment, context: RequestContext): Promise<Payment> {
    const invoiceIds = payment.invoiceId
      ? [payment.invoiceId]
      : [
          ...new Set(
            (payment.applications ?? [])
              .filter((a): a is InvoiceLeg => a.targetType === 'invoice')
              .map((a) => a.invoiceId),
          ),
        ];
    if (invoiceIds.length === 0) return payment;
    try {
      const invoiceAmountsDue = await Promise.all(
        invoiceIds.map(async (invoiceId) => {
          const invoice = await this.invoicesService.getEntity(schoolId, invoiceId, context);
          return { invoiceId, amountDue: invoice.amountDue };
        }),
      );
      return {
        ...payment,
        invoiceAmountsDue,
        ...(invoiceAmountsDue.length === 1 ? { invoiceAmountDue: invoiceAmountsDue[0].amountDue } : {}),
      };
    } catch {
      return payment;
    }
  }

  private async findSameSend(schoolId: string, hash: string, context: RequestContext): Promise<SameSend> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.getItem<{ paymentId: string; sentAtMs: number }>(
      client,
      context.tenantId,
      EntityKeyBuilder.paymentSend(schoolId, hash),
      { consistentRead: true },
    );
    if (!row) return { hash };
    const seen: SameSend = { hash, seenPaymentId: row.paymentId };
    if (Date.now() - row.sentAtMs >= SAME_PAYMENT_MS) return seen;
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, row.paymentId),
      { consistentRead: true },
    );
    // A voided, refunded or bounced payment is no longer the money: record it anew.
    const stands = payment?.status === 'completed' && payment.clearance !== 'bounced';
    return stands ? { ...seen, first: payment } : seen;
  }

  /** Written with the payment, so of two sends at the same moment only one commits. */
  private sendRecordPut(schoolId: string, send: SameSend, paymentId: string, context: RequestContext): TransactItem {
    const now = Date.now();
    return {
      Put: {
        TableName: this.dynamoDBClient.getTableName(),
        Item: {
          tenantId: context.tenantId,
          entityKey: EntityKeyBuilder.paymentSend(schoolId, send.hash),
          entityType: 'PAYMENT_SEND',
          schoolId,
          paymentId,
          sentAtMs: now,
          ttl: Math.floor(now / 1000) + PAYMENT_IDEMPOTENCY_TTL_HOURS * 3600,
        },
        ...(send.seenPaymentId
          ? { ConditionExpression: 'paymentId = :seen', ExpressionAttributeValues: { ':seen': send.seenPaymentId } }
          : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
      },
    };
  }

  /**
   * Answers a payment sent again with the one already recorded. A new key is
   * tied to it too, so a later retry with that key cannot record it twice.
   */
  private async answerWithFirst(
    schoolId: string,
    first: PaymentEntity,
    dto: RecordManualPaymentDto,
    context: RequestContext,
  ): Promise<Payment> {
    if (dto.idempotencyKey) {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      try {
        await this.dynamoDBClient.transactWrite(client, [{
          Put: {
            TableName: this.dynamoDBClient.getTableName(),
            Item: createPaymentIdempotencySentinel(
              context.tenantId,
              schoolId,
              dto.idempotencyKey,
              first.paymentId,
              context.userId,
              manualPaymentRequestHash(dto),
            ),
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        }]);
      } catch (err: any) {
        if ((err?.name ?? '') !== 'TransactionCanceledException') throw err;
      }
    }
    this.logger.log({ action: 'payment.resend_answered', schoolId, paymentId: first.paymentId });
    return this.withCurrentAmountDue(schoolId, paymentEntityToDto(first), context);
  }

  /**
   * The response for a request whose idempotency key already recorded a
   * payment. A voided or fully refunded payment is not replayed: the caller
   * would be told the money was recorded when none of it is on the books. A
   * partly refunded payment still holds money, so it is replayed.
   */
  private replayPayment(prior: PaymentEntity): Payment {
    if (prior.status === 'cancelled' || prior.status === 'refunded') {
      throw new ConflictException({
        code: FinanceErrors.PAYMENT_IDEMPOTENCY_KEY_VOIDED,
        message:
          `This request already recorded payment ${prior.receiptNumber ?? prior.paymentId}, ` +
          `which has since been ${prior.status === 'refunded' ? 'refunded in full' : 'voided'}. ` +
          'Send a new idempotency key to record the payment again.',
        params: { paymentId: prior.paymentId, status: prior.status },
      });
    }
    return paymentEntityToDto(prior);
  }

  /**
   * LILI-BUG #501 — the `Limit: 1` this used to carry was applied by DDB
   * BEFORE the FilterExpression, against a school-scoped partition holding
   * every payment the school ever took: one arbitrary row was read, filtered
   * away, and the caller concluded "no pending session". Read to exhaustion
   * with a hard page cap instead.
   */
  private async findPendingForInvoice(
    schoolId: string,
    invoiceId: string,
    gateway: string,
    context: RequestContext,
  ): Promise<PaymentEntity | null> {
    const [match] = await this.findPending(
      schoolId,
      'invoiceId = :invoiceId AND gateway = :gateway AND #status = :pending',
      { ':invoiceId': invoiceId, ':gateway': gateway },
      context,
      (payment) => payment.status === 'pending',
      PENDING_PAYMENT_SCAN_MAX_PAGES,
    );
    return match ?? null;
  }

  /** Pending payments of a school, newest first; `maxPages` unset reads them all. */
  private async findPending(
    schoolId: string,
    filter: string,
    values: Record<string, unknown>,
    context: RequestContext,
    wanted: (payment: PaymentEntity) => boolean,
    maxPages = Infinity,
  ): Promise<PaymentEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const found: PaymentEntity[] = [];

    let lastKey: ReturnType<typeof decodeCursor>;
    let pages = 0;

    do {
      const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
        client,
        'GSI1',
        gsi1pk,
        'PAYMENT#pending',
        'begins_with',
        filter,
        { ...values, ':pending': 'pending' },
        { '#status': 'status' },
        PENDING_PAYMENT_SCAN_PAGE_SIZE,
        // Newest first: a page cap must truncate the OLDEST rows.
        false,
        lastKey,
      );

      // A voided payment keeps its `PAYMENT#pending#...` gsi1sk, so the key
      // prefix alone does not prove the row is still pending. Re-assert the
      // attribute rather than trusting the index.
      found.push(...result.items.filter(wanted));
      if (found.length > 0 && maxPages !== Infinity) return found;

      lastKey = decodeCursor(result.lastEvaluatedKey);
      pages++;
    } while (lastKey && pages < maxPages);

    return found;
  }

  /**
   * Refuses a new online payment while an earlier one for any of these bills
   * could still have taken the money. The provider is asked first: what it
   * confirms is recorded, what it refused is closed, and what it cannot say
   * yet blocks, until the office releases it.
   */
  private async assertNoUnconfirmedOnlinePayment(
    schoolId: string,
    invoices: ReadonlyArray<{ invoiceId: string; studentId: string }>,
    context: RequestContext,
  ): Promise<void> {
    const ids = new Set(invoices.map((inv) => inv.invoiceId));
    const earlier = await this.findPending(
      schoolId,
      '#status = :pending',
      {},
      context,
      (p) =>
        p.status === 'pending'
        && !!p.gatewaySessionId
        && !p.metadata?.releasedAt
        && (p.invoiceId ? ids.has(p.invoiceId) : !!p.applications?.some((a) => a.targetType === 'invoice' && ids.has(a.invoiceId))),
    );
    for (const payment of earlier) {
      const answer = await this.askProvider(payment, context);
      if (answer?.status === 'failed' || answer?.status === 'cancelled') {
        await this.failPayment(payment, answer.failureReason, context);
        continue;
      }
      const params = await this.earlierPaymentParams(payment, invoices, context);
      // Confirmed but its bill cannot take it: still unsettled, for the office.
      const settled = !!answer?.success
        && await this.completePayment(payment, answer.gatewayTransactionId, context).then(() => true, (err: unknown) => {
          this.logger.warn(`Confirmed payment ${payment.paymentId} could not be applied: ${(err as Error).message}`);
          return false;
        });
      if (!settled) throw this.paymentConfirming(params);
      throw new ConflictException({
        code: FinanceErrors.PAYMENT_ALREADY_CONFIRMED,
        message: 'Your earlier payment has gone through. Refresh to see what is still due.',
        ...(params ? { params } : {}),
      });
    }
  }

  private paymentConfirming(params?: Record<string, string>): ConflictException {
    return new ConflictException({
      code: FinanceErrors.PAYMENT_CONFIRMING,
      message: 'Your earlier payment for this bill is still being confirmed. Please don\'t pay again yet.',
      ...(params ? { params } : {}),
    });
  }

  /**
   * Which payment to show the payer, only when every child in it is among the
   * children of this request, which the route has already checked are theirs.
   */
  private async earlierPaymentParams(
    payment: PaymentEntity,
    invoices: ReadonlyArray<{ studentId: string }>,
    context: RequestContext,
  ): Promise<Record<string, string> | undefined> {
    const sessionId = payment.gatewaySessionId!;
    const session = await this.resolveSessionContext(sessionId, context);
    const mine = new Set(invoices.map((inv) => inv.studentId));
    if (!(session.studentIds ?? [session.studentId]).every((id) => mine.has(id!))) return undefined;
    return { paymentId: payment.paymentId, paymentSessionId: sessionId };
  }

  /** The provider's answer on a pending payment; null when it cannot be asked. */
  private async askProvider(payment: PaymentEntity, context: RequestContext): Promise<GatewayVerifyResult | null> {
    if (!this.gatewayRegistry.hasAdapter(payment.gateway)) return null;
    try {
      const config = await this.gatewayConfigService.getEntity(payment.schoolId, payment.gateway, context);
      return await this.gatewayRegistry.getAdapter(payment.gateway).verifyPayment(
        { transactionId: payment.gatewaySessionId!, amount: payment.amount, callbackData: providerCallbackData(payment, {}) },
        config,
      );
    } catch (error: any) {
      this.logger.warn(`Gateway check failed for ${payment.paymentId}: ${error.message}`);
      return null;
    }
  }

  /**
   * Marks the bill with the payment now being started, only if no other start
   * has marked it since it was read, so two starts at once cannot both go on.
   */
  private claimOnlineStart(invoice: InvoiceEntity, paymentId: string): TransactItem {
    const seen = invoice.onlinePaymentId;
    return {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: invoice.tenantId, entityKey: invoice.entityKey },
        UpdateExpression: 'SET onlinePaymentId = :new',
        ConditionExpression: seen ? 'onlinePaymentId = :seen' : 'attribute_not_exists(onlinePaymentId)',
        ExpressionAttributeValues: { ':new': paymentId, ...(seen ? { ':seen': seen } : {}) },
      },
    };
  }

  /** A lost claim means another start got there first. */
  private async writeStart(client: DynamoDBDocumentClient, items: TransactItem[]): Promise<void> {
    try {
      await this.dynamoDBClient.transactWrite(client, items);
    } catch (err) {
      if ((err as { name?: string })?.name === 'TransactionCanceledException') throw this.paymentConfirming();
      throw err;
    }
  }

  /** The payer was never sent to the provider, so there is nothing to confirm. */
  private async abandonUnstarted(payment: PaymentEntity, context: RequestContext, err: unknown): Promise<never> {
    await this.failPayment(payment, 'The provider could not start the payment', context);
    throw err;
  }

  /**
   * The office's way out of a payment the provider cannot settle: the family
   * may start another. The payment stays pending and is still checked, so money
   * that arrives later is recorded.
   */
  async releasePendingPayment(
    schoolId: string,
    paymentId: string,
    reason: string,
    context: RequestContext,
  ): Promise<Payment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, paymentId),
    );
    if (!payment) throw new NotFoundException({ code: FinanceErrors.PAYMENT_NOT_FOUND, message: `Payment ${paymentId} not found` });
    if (payment.status !== 'pending' || !payment.gatewaySessionId) {
      throw new ConflictException({
        code: FinanceErrors.PAYMENT_NOT_AWAITING_CONFIRMATION,
        message: 'Only an online payment still being confirmed can be released.',
      });
    }

    if (await moneyRulesOn(context)) {
      assertMayAsk(await moneyStanding(this.identityClient, schoolId, context), 'payment_void');
    }

    // One last check: a payment the provider can answer for is settled, not released.
    const answer = await this.askProvider(payment, context);
    if (answer?.success) {
      const settled = await this.completePayment(payment, answer.gatewayTransactionId, context).catch(() => undefined);
      if (settled) return settled.payment;
    }
    if (answer?.status === 'failed' || answer?.status === 'cancelled') {
      return (await this.failPayment(payment, answer.failureReason, context)).payment;
    }

    const now = new Date().toISOString();
    const metadata = { ...payment.metadata, releasedAt: now, releasedBy: context.userId, releaseReason: reason };
    await this.dynamoDBClient.updateItemWithAudit(
      client,
      context.tenantId,
      payment.entityKey,
      'SET metadata = :metadata, updatedAt = :now, #v = #v + :one',
      { ':metadata': metadata, ':now': now, ':one': 1, ':currentVersion': payment.version, ':pending': 'pending' },
      '#v = :currentVersion AND #status = :pending',
      { '#status': 'status', '#v': 'version' },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'payment.released',
        subjectType: 'PAYMENT',
        subjectId: payment.paymentId,
        schoolId,
        ...(payment.studentId ? { studentId: payment.studentId } : {}),
        amount: payment.amount,
        reason,
        before: { status: 'pending' },
        after: { status: 'pending', releasedForNewPayment: true },
      }, context),
    );
    return paymentEntityToDto({ ...payment, metadata, version: payment.version + 1, updatedAt: now });
  }

  /**
   * LILI-BUG #501 — O(1) GetItem on the sentinel row written inside the
   * payment's own transaction, replacing a GSI1 Query whose `Limit: 1` was
   * applied before its `idempotencyKey` filter and therefore effectively
   * never matched. Sentinel and payment commit atomically, so a sentinel
   * hit implies the payment row exists.
   *
   * Returns null for payments recorded before this shipped — they carry an
   * `idempotencyKey` attribute but no sentinel. The lookup they had was
   * already non-functional, so nothing regresses.
   */
  private async findByIdempotencyKey(
    schoolId: string,
    idempotencyKey: string,
    context: RequestContext,
    requestHash?: string,
  ): Promise<PaymentEntity | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const sentinel = await this.dynamoDBClient.getItem<PaymentIdempotencySentinel>(
      client,
      context.tenantId,
      EntityKeyBuilder.paymentIdempotency(schoolId, idempotencyKey),
    );
    if (!sentinel) return null;
    if (requestHash && sentinel.requestHash && sentinel.requestHash !== requestHash) {
      throw new ConflictException({
        code: FinanceErrors.IDEMPOTENCY_KEY_REUSED,
        message:
          'This idempotency key already recorded a different payment. ' +
          'Send a new key to record a changed payment.',
        params: { paymentId: sentinel.paymentId },
      });
    }

    return this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, sentinel.paymentId),
    );
  }
}
