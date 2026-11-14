import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import {
  Injectable, Logger, NotFoundException, BadRequestException, ConflictException, ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PdfLogoOptimizerService } from '../common/services/pdf-logo-optimizer.service';
import { SequenceService } from '../common/services/sequence.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { renderReceiptToPdfBuffer } from './receipt-pdf.renderer';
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
} from '../common/entities/payment.entity';
import { InvoiceEntity } from '../common/entities/invoice.entity';
import { BillingAccountEntity } from '../common/entities/billing-account.entity';
import type { RefundRequestEntity } from '../common/entities/refund-request.entity';
import { findClaimableRefund, untaggedCompletedRefunds } from '../refunds/refund-claim';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { paymentEntityToDto } from '../common/mappers/payment.mapper';
import type {
  Payment,
  Receipt,
  RecordManualPaymentDto,
  CreateRefundWithModeDto,
  InvoiceAdjustment,
  InitiatePaymentRequest,
  InitiatePaymentResponse,
  VerifyPaymentResponse,
} from '@aibrains/shared-types';
import {
  loadReceiptSources,
  previousBalanceLabel,
  receiptIsAllocation,
  type ReceiptSourceLoaders,
} from './receipt-sources';
import { refundWouldStrandMoney } from './payment-shape';
import { addOpeningSettlement } from './opening-settlement';
import { gatewayDisplayName } from './gateway-display';
import { requestHash } from '../common/utils/request-hash';
import { localIsoDate } from '../common/utils/local-date.util';
import { addMoney, cmpMoney, subMoney, sumMoney } from '../common/utils/money';
import { FinanceErrors } from '../common/errors/finance-errors';
import { assertConcessionApprover } from '../common/utils/concession-approver';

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

/** FIN-5.7 — a refund can lower the charge of a live invoice, including a paid one. */
const ADJUSTABLE_BY_REFUND = new Set(['issued', 'partially_paid', 'overdue', 'paid']);

/**
 * FIN-3.6 — a refund key is bound to the payment, the amount and the reason;
 * FIN-5.7 — and to a `price_reduced` mode; FIN-7.2 — and to the refund
 * request it carries out. A refund with neither hashes as it did before.
 */
export function refundRequestHash(
  paymentId: string,
  dto: { amount: number; reason: string; mode?: CreateRefundWithModeDto['mode']; refundRequestId?: string },
): string {
  return requestHash({
    paymentId,
    amount: dto.amount,
    reason: dto.reason,
    mode: dto.mode === 'price_reduced' ? dto.mode : undefined,
    refundRequestId: dto.refundRequestId || undefined,
  });
}

/** FIN-7.2 — a request can be carried out once it is approved, or while it is being processed. */
const REFUND_REQUEST_EXECUTABLE = new Set(['approved', 'processing']);

/**
 * FIN-7.3 review — while the tenant's refund approval setting has never been
 * read in this instance and identity cannot answer, refunds above this amount
 * (tenant currency; the NPR 5,000 the policy suggests) are refused with 503
 * and smaller ones go through. A setting read before is used for 24 hours.
 */
export const REFUND_APPROVAL_UNKNOWN_FLOOR = 5000;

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
  });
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
        : { targetType: 'invoice', target: a.invoiceId, amount: a.amount },
    )
    .sort((x, y) =>
      x.targetType === y.targetType
        ? x.target.localeCompare(y.target) || x.amount - y.amount
        : x.targetType.localeCompare(y.targetType),
    );
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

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

    // 1. Idempotency check
    const paymentRequestHash = manualPaymentRequestHash(dto);
    if (dto.idempotencyKey) {
      const existing = await this.findByIdempotencyKey(schoolId, dto.idempotencyKey, context, paymentRequestHash);
      if (existing) return this.withCurrentAmountDue(schoolId, this.replayPayment(existing), context);
    }

    // FIN-3.3 — after the replay check, so a retry of an accepted payment
    // still replays across the school's midnight.
    await this.assertPaidDateNotInFuture(dto.paidDate, context);

    if (dto.applications) {
      return this.recordMultiTargetManualPayment(schoolId, dto, dto.applications, context);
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
    const toInvoice = Math.min(dto.amount, round2(invoice.amountDue));
    const toOpening = Math.min(subMoney(dto.amount, toInvoice), round2(openingRemaining));
    const leftover = subMoney(subMoney(dto.amount, toInvoice), toOpening);

    if (leftover > 0) {
      // Plan §PD.2.3 case 5: overpayment beyond invoice + opening is
      // rejected outright. The credit-memo flow doesn't exist in V1;
      // see runbook PD.4.1 for the operator workaround (issue a $0
      // adjustment invoice OR record two smaller payments).
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_EXCEEDS_ALLOCATABLE,
        message:
          `Payment amount (${dto.amount}) exceeds total allocatable `
          + `(invoice due ${invoice.amountDue} + opening remaining ${openingRemaining}). `
          + `Reduce the payment to at most ${addMoney(invoice.amountDue, openingRemaining)}.`,
        params: {
          amount: dto.amount,
          invoiceDue: invoice.amountDue,
          openingRemaining,
          allocatable: addMoney(invoice.amountDue, openingRemaining),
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
    );

    if (dto.referenceNumber) {
      paymentEntity.gatewayTransactionId = dto.referenceNumber;
    }
    if (dto.notes) {
      paymentEntity.metadata = { ...paymentEntity.metadata, notes: dto.notes };
    }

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
    );

    // Pilot PD.2.3 — one ledger Put per application, ordered (invoice
    // FIRST, opening LAST). Per-entry description names the target so
    // operators can read the ledger without joining back to the
    // payment row.
    const composite = await this.studentAccountsService.buildCompositeLedgerTransactItems(
      account,
      applications.map(app => ({
        entryType: 'payment' as const,
        referenceId: paymentEntity.paymentId,
        description:
          app.targetType === 'invoice'
            ? `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · invoice ${invoice.invoiceNumber}`
            : `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · opening balance`,
        debit: 0,
        credit: app.amount,
      })),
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
        const ledgerLabels = applications.map((app, i) =>
          `ledger_put_${i}_${app.targetType}`,
        );
        const labels = ['payment_put', 'invoice_apply', ...ledgerLabels, 'account_update', 'audit_put'];
        if (sentinelItems.length > 0) labels.push('idempotency_sentinel');

        const replayed = await this.replayOnSentinelConflict(
          schoolId, dto.idempotencyKey, labels, reasons, context, manualPaymentRequestHash(dto),
        );
        if (replayed) return replayed;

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
   *   - exactly one invoice: `invoiceId`, `studentId`, `studentAccountId` and
   *     the grade snapshot are that invoice's, as on a single-invoice payment.
   *     Any previous-balance entry must be that same student's, because the
   *     refund path reverses such a row against the payment's own student.
   *   - no invoice, one previous balance: `invoiceId` null; `studentId` and
   *     `studentAccountId` are that student's.
   *   - anything else: all three null.
   */
  private async recordMultiTargetManualPayment(
    schoolId: string,
    dto: RecordManualPaymentDto,
    applicationsInput: NonNullable<RecordManualPaymentDto['applications']>,
    context: RequestContext,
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
        message: 'idempotencyKey is required when a payment settles a previous balance',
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
      : await this.resolveCurrencyWithoutInvoice(dto, context);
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
      if (app.amount - invoice.amountDue > 0.01) {
        throw new ConflictException({
          code: FinanceErrors.PAYMENT_APPLICATION_EXCEEDS_DUE,
          message:
            `Allocation (${app.amount}) for invoice ${invoice.invoiceNumber} exceeds its `
            + `current amount due (${invoice.amountDue}). The invoice changed since it was `
            + `loaded — refresh and retry.`,
          params: {
            invoiceId: invoice.invoiceId,
            invoiceNumber: invoice.invoiceNumber,
            allocated: app.amount,
            amountDue: invoice.amountDue,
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
    const plan = invoiceInputs.length > 0
      ? planPaymentAllocation(
          toInvoices,
          invoiceEntities.map(inv => ({
            invoiceId: inv.invoiceId,
            invoiceNumber: inv.invoiceNumber,
            studentAccountId: inv.studentAccountId,
            amountDue: inv.amountDue,
            dueDate: inv.dueDate,
          })),
          'explicit',
          invoiceInputs,
        )
      : [];
    const orderedInvoices = plan.map(p => invoiceById.get(p.invoiceId)!);

    // A one-invoice payment is stored as that student's payment, so it can
    // only settle that student's previous balance.
    const soleInvoice = orderedInvoices.length === 1 ? orderedInvoices[0] : null;
    if (soleInvoice) {
      const other = openingInputs.find(o => o.studentId !== soleInvoice.studentId);
      if (other) {
        throw new BadRequestException({
          code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
          message:
            `A payment for one invoice can settle only that student's previous balance. `
            + `Invoice ${soleInvoice.invoiceNumber} belongs to another student than the `
            + `previous-balance entry; record them as separate payments, or include a second invoice.`,
          params: { invoiceId: soleInvoice.invoiceId, studentId: other.studentId },
        });
      }
    }

    // 6. Billing accounts — one per DISTINCT student: invoice students in
    // first-appearance order of the plan, then students paying only a
    // previous balance (this fixes the per-account grouping order in the
    // transaction and in the cancellation labels).
    const orderedStudentIds = [
      ...new Set([...orderedInvoices.map(inv => inv.studentId), ...openingInputs.map(o => o.studentId)]),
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
        gradeLevel: soleInvoice?.gradeLevel,
        gradeLevelResolutionStatus: soleInvoice?.gradeLevelResolutionStatus,
        applications,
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
    );
    if (dto.referenceNumber) {
      paymentEntity.gatewayTransactionId = dto.referenceNumber;
    }
    if (dto.notes) {
      paymentEntity.metadata = { ...paymentEntity.metadata, notes: dto.notes };
    }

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
    for (const [i, planEntry] of plan.entries()) {
      const invoice = orderedInvoices[i];
      const apply = this.invoicesService.buildApplyPaymentTransactItem(invoice, planEntry.amount, context);
      transactItems.push(apply.item);
      invoiceAmountsDue.push({ invoiceId: invoice.invoiceId, amountDue: apply.newAmountDue });
      labels.push(`invoice_apply_${i}_${invoice.invoiceNumber}`);
    }

    const allLedgerEntryIds: string[] = [];
    for (const studentId of orderedStudentIds) {
      const account = accountByStudentId.get(studentId)!;
      const toOpening = openingAmountByStudentId.get(studentId) ?? 0;
      const ledgerInputs = plan
        .filter(p => invoiceById.get(p.invoiceId)!.studentId === studentId)
        .map(p => ({
          entryType: 'payment' as const,
          referenceId: paymentEntity.paymentId,
          description:
            `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · invoice `
            + `${invoiceById.get(p.invoiceId)!.invoiceNumber}`,
          debit: 0,
          credit: p.amount,
        }));
      if (toOpening > 0) {
        ledgerInputs.push({
          entryType: 'payment' as const,
          referenceId: paymentEntity.paymentId,
          description: `Payment ${paymentEntity.receiptNumber} via ${gatewayDisplayName(dto.gateway)} · opening balance`,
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

    // DDB hard ceiling — the schema's cap of 20 entries keeps us ≤ 62; assert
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
   * held in the tenant's currency, so that is the answer; the caller's own
   * declaration is used only when the workspace settings cannot be read.
   * Refuses rather than guesses: a payment row with a wrong currency cannot
   * be corrected afterwards.
   */
  private async resolveCurrencyWithoutInvoice(
    dto: RecordManualPaymentDto,
    context: RequestContext,
  ): Promise<string> {
    const settings = await this.identityClient.getWorkspaceSettings(context);
    const currency = settings?.regional?.defaultCurrency ?? dto.currency;
    if (!currency) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_PAYMENT_APPLICATIONS,
        message:
          'The school currency could not be read, and this payment names no invoice to take it from. '
          + "Send 'currency' with the payment, or retry.",
      });
    }
    return currency;
  }

  /**
   * Resolve a payment session to its schoolId and studentId for ownership checks.
   * O(1) DynamoDB GetItem on the SESSION mapping entity.
   */
  async resolveSessionContext(
    sessionId: string,
    context: RequestContext,
  ): Promise<{ schoolId: string; studentId: string }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sessionMapping = await this.dynamoDBClient.getItem<{
      paymentId: string;
      schoolId: string;
      invoiceId: string;
      studentId?: string;
    }>(client, context.tenantId, EntityKeyBuilder.paymentSession(sessionId));

    if (!sessionMapping) {
      throw new NotFoundException(`Payment session ${sessionId} not found`);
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

    const payment = paymentEntityToDto(entity);

    const invoiceApps = (entity.applications ?? []).filter(
      (a): a is Extract<PaymentApplication, { targetType: 'invoice' }> =>
        a.targetType === 'invoice',
    );
    if (!entity.invoiceId && invoiceApps.length >= 2) {
      const targets = await this.getTargetInvoiceEntities(
        schoolId,
        invoiceApps.map((a) => a.invoiceId),
        context,
      );
      // A previous-balance leg belongs to a student too, who may have no
      // invoice on this payment.
      return {
        payment,
        ownershipStudentIds: [...new Set([...targets.map((t) => t.studentId), ...previousBalanceStudentIds(entity)])],
      };
    }
    if (!entity.invoiceId) {
      const students = previousBalanceStudentIds(entity);
      if (students.length > 0) return { payment, ownershipStudentIds: students };
    }

    return { payment, ownershipStudentIds: [entity.studentId || ''] };
  }

  async listBySchool(
    schoolId: string,
    context: RequestContext,
    options: { status?: string; gateway?: string; limit?: number; cursor?: string } = {},
  ): Promise<{ items: Payment[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};

    if (options.status) {
      filterParts.push('#status = :status');
      filterValues[':status'] = options.status;
    }
    if (options.gateway) {
      filterParts.push('gateway = :gateway');
      filterValues[':gateway'] = options.gateway;
    }

    const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
      client,
      'GSI1',
      gsi1pk,
      'PAYMENT',
      'begins_with',
      filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      Object.keys(filterValues).length > 0 ? filterValues : undefined,
      filterParts.some(p => p.includes('#status')) ? { '#status': 'status' } : undefined,
      options.limit || 50,
      false,
      decodeCursor(options.cursor),
    );

    // Enrich payments with student name + invoice number from related
    // invoices. FB-4.5: multi-target family payments carry invoiceId=null —
    // they list fine, just without single-invoice enrichment (their
    // breakdown is in applications[]).
    const invoiceIds = [...new Set(result.items.map(p => p.invoiceId))]
      .filter((id): id is string => !!id);
    const invoiceKeys = invoiceIds.map(invoiceId => ({
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.invoice(schoolId, invoiceId),
    }));

    let invoiceMap: Map<string, { studentName: string; invoiceNumber: string }> = new Map();
    try {
      const invoices = await this.dynamoDBClient.batchGetItems<InvoiceEntity>(client, invoiceKeys);
      invoiceMap = new Map(
        invoices.map(inv => [inv.invoiceId, { studentName: inv.studentName, invoiceNumber: inv.invoiceNumber }]),
      );
    } catch (err: any) {
      this.logger.warn(`Failed to enrich payments with invoice data: ${err.message}`);
    }

    return {
      items: result.items.map(p => paymentEntityToDto(p, p.invoiceId ? invoiceMap.get(p.invoiceId) : undefined)),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * List payments for a specific (school, gradeLevel) pair — Sprint A.4.
   *
   * Mirror of `InvoicesService.listBySchoolAndGrade`. Uses GSI14 with
   * `begins_with(gsi14sk, 'PAYMENT#')` to narrow within the shared
   * (invoice + payment) GSI namespace. Sparse — only payments whose
   * snapshot `gradeLevel` is truthy appear here.
   *
   * Same invoice-enrichment as `list()` so the response carries
   * studentName + invoiceNumber alongside each payment.
   */
  async listBySchoolAndGrade(
    schoolId: string,
    gradeLevel: string,
    context: RequestContext,
    options: { status?: string; gateway?: string; limit?: number; cursor?: string } = {},
  ): Promise<{ items: Payment[]; lastEvaluatedKey?: string; hasMore: boolean }> {
    if (!gradeLevel || !gradeLevel.trim()) {
      throw new BadRequestException(
        `listBySchoolAndGrade requires a non-empty gradeLevel; got ${JSON.stringify(gradeLevel)}`,
      );
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi14pk = GSIKeyBuilder.schoolGradeScope(context.tenantId, schoolId, gradeLevel);

    const filterParts: string[] = [];
    const filterValues: Record<string, unknown> = {};
    const filterNames: Record<string, string> = {};

    if (options.status) {
      filterParts.push('#status = :status');
      filterValues[':status'] = options.status;
      filterNames['#status'] = 'status';
    }
    if (options.gateway) {
      filterParts.push('gateway = :gateway');
      filterValues[':gateway'] = options.gateway;
    }

    const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
      client,
      'GSI14',
      gsi14pk as string,
      'PAYMENT',
      'begins_with',
      filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      Object.keys(filterValues).length > 0 ? filterValues : undefined,
      Object.keys(filterNames).length > 0 ? filterNames : undefined,
      options.limit || 50,
      false,
      decodeCursor(options.cursor),
    );

    this.logger.log(
      `listBySchoolAndGrade entity=PAYMENT schoolId=${schoolId} grade=${gradeLevel} returned=${result.items.length}`,
    );

    // Enrich payments with student name + invoice number from related
    // invoices (mirror of `list()`). FB-4.5: null-invoiceId tolerance —
    // multi-target payments never appear here (no gradeLevel → no GSI14
    // keys) but the guard keeps the two enrichment blocks identical.
    const invoiceIds = [...new Set(result.items.map(p => p.invoiceId))]
      .filter((id): id is string => !!id);
    const invoiceKeys = invoiceIds.map(invoiceId => ({
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.invoice(schoolId, invoiceId),
    }));

    let invoiceMap: Map<string, { studentName: string; invoiceNumber: string }> = new Map();
    try {
      const invoices = await this.dynamoDBClient.batchGetItems<InvoiceEntity>(client, invoiceKeys);
      invoiceMap = new Map(
        invoices.map(inv => [inv.invoiceId, { studentName: inv.studentName, invoiceNumber: inv.invoiceNumber }]),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`listBySchoolAndGrade: failed to enrich payments with invoice data: ${msg.slice(0, 200)}`);
    }

    return {
      items: result.items.map(p => paymentEntityToDto(p, p.invoiceId ? invoiceMap.get(p.invoiceId) : undefined)),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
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
      'invoiceId = :invoiceId OR contains(applicationInvoiceIds, :invoiceId)',
      { ':invoiceId': invoiceId },
    );

    if (!options.parentScoped) {
      return result.items.map((entity) => paymentEntityToDto(entity));
    }
    return this.mapWithMultiTargetRedaction(schoolId, result.items, context);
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
    context: RequestContext,
  ): Promise<Payment[]> {
    const isMultiTarget = (e: PaymentEntity): boolean =>
      !e.invoiceId && (e.applicationInvoiceIds?.length ?? 0) >= 2;

    const targetInvoiceIds = new Set<string>();
    for (const e of entities) {
      if (isMultiTarget(e)) {
        for (const id of e.applicationInvoiceIds!) targetInvoiceIds.add(id);
      }
    }
    if (targetInvoiceIds.size === 0) {
      return entities.map((entity) => paymentEntityToDto(entity));
    }

    // Fails closed to [] on identity/academics trouble → all multi rows redact.
    const linked = new Set(
      await this.identityClient.getLinkedStudentIds(context.userId, schoolId, context),
    );

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // Unlike getTargetInvoiceEntities (404 on a missing target — detail
    // path), a missing row here just means "not owned" — never fail a
    // whole payment list over one corrupt reference.
    const rows = await this.dynamoDBClient.batchGetItems<InvoiceEntity>(
      client,
      [...targetInvoiceIds].map((id) => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.invoice(schoolId, id),
      })),
    );
    const studentByInvoice = new Map(rows.map((r) => [r.invoiceId, r.studentId]));

    return entities.map((entity) => {
      const dto = paymentEntityToDto(entity);
      if (!isMultiTarget(entity)) return dto;
      const ownsAll =
        entity.applicationInvoiceIds!.every((id) => {
          const studentId = studentByInvoice.get(id);
          return studentId !== undefined && linked.has(studentId);
        })
        // The breakdown also names whose previous balance was paid.
        && previousBalanceStudentIds(entity).every((studentId) => linked.has(studentId));
      if (!ownsAll) {
        delete dto.applications;
        delete dto.familyId;
      }
      return dto;
    });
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

    if (payment.status !== 'completed') {
      throw new BadRequestException('Receipt is only available for completed payments');
    }

    // A payment that did not go wholly to one invoice (several invoices, a
    // previous balance, or both) has no single invoice to project line items
    // from: its receipt lists what the money was applied to.
    if (!payment.invoiceId || receiptIsAllocation(payment)) {
      return this.getAllocationReceipt(schoolId, payment, context);
    }

    // Fetch the invoice for line item details, then look up the student
    // identity to surface the governance-correct identifiers (school roll
    // number + CEHRD/IEMIS) that replace the internal `studentId` UUID on
    // the operator-facing receipt. Identity lookup is best-effort: on
    // failure it returns null and the receipt falls back to the legacy
    // shape (studentId-only) rather than 5xx-ing.
    const invoice = await this.invoicesService.get(schoolId, payment.invoiceId, context);
    const student = await this.identityClient.getStudentInfo(invoice.studentId, context);

    // `payment.paidBy` is the *recorder* — the staff user who entered the
    // payment — stored as a userId UUID. Resolve it to a display name so
    // the receipt's "Recorded By" line carries a human name, not a UUID.
    const recordedBy = await this.resolveRecordedBy(payment.paidBy, invoice.studentName, context);

    const receipt: Receipt = {
      receiptNumber: payment.receiptNumber || `RCP-${paymentId.substring(0, 8)}`,
      paymentId: payment.id,
      invoiceNumber: invoice.invoiceNumber,
      transactionId: payment.gatewayTransactionId || payment.id,
      studentName: invoice.studentName,
      studentId: invoice.studentId,
      studentNumber: student?.studentNumber,
      emisStudentId: student?.emisStudentId,
      schoolName: invoice.schoolName,
      paidDate: payment.paidAt || payment.createdAt,
      amount: payment.amount,
      currency: payment.currency,
      gateway: payment.gateway,
      gatewayDisplayName: gatewayDisplayName(payment.gateway),
      lineItems: invoice.lineItems.map(li => ({
        description: li.description,
        amount: li.amount,
        taxAmount: li.taxAmount,
        total: li.total,
      })),
      subtotal: invoice.subtotal,
      taxTotal: invoice.taxTotal,
      discountTotal: invoice.discountTotal,
      grandTotal: invoice.grandTotal,
      taxBreakdown: {
        taxableAmount: invoice.subtotal - invoice.discountTotal,
        taxAmount: invoice.taxTotal,
      },
      paidBy: recordedBy,
    };
    return { receipt, ownershipStudentIds: [invoice.studentId] };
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
    context: RequestContext,
  ): Promise<{ receipt: Receipt; ownershipStudentIds: string[] }> {
    const sources = await loadReceiptSources(payment, this.receiptSourceLoaders(schoolId, context));
    if (sources.kind !== 'allocation') {
      throw new Error(`Payment ${payment.id} has an invoice; its receipt is the invoice's.`);
    }
    const studentNames = sources.studentNames.join(', ');
    const [recordedBy, schoolName] = await Promise.all([
      this.resolveRecordedBy(payment.paidBy, studentNames, context),
      sources.invoice
        ? Promise.resolve(sources.invoice.schoolName)
        : this.identityClient.getSchoolName(schoolId, context).catch(() => null),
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
      invoiceNumber:
        sources.invoiceRows.length === 1
          ? sources.invoiceRows[0].invoiceNumber
          : sources.invoiceRows.length > 1
            ? `${sources.invoiceRows.length} invoices`
            : previousBalanceLabel('en'),
      transactionId: payment.gatewayTransactionId || payment.id,
      studentName: studentNames,
      studentId: sources.studentIds[0],
      schoolName: schoolName ?? '',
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
    };
    return { receipt, ownershipStudentIds: sources.studentIds };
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
   * Resolve the `paidBy` value stored on a payment to a human-readable
   * "Recorded By" string for receipt rendering. Today `payment.paidBy`
   * is set to `context.userId` (a UUID) at record time — see
   * `recordManualPayment`. To surface a real name on the receipt:
   *   1. If it looks like a UUID → look up the user's display name.
   *   2. If lookup fails OR the value was never UUID-shaped (legacy
   *      records where some operators may have stored a free-form
   *      name directly) → trust the stored value.
   *   3. If still empty → fall back to the student name (mirrors the
   *      pdf-renderer fallback in `receipt-pdf.renderer.ts`).
   *
   * This is a read-time projection. The product follow-up is to capture
   * either an actual payer name (parent/guardian) OR a denormalized
   * recordedByName at payment record time; until then this resolver
   * keeps the UUID out of customer-facing documents.
   */
  private async resolveRecordedBy(
    paidByValue: string | null | undefined,
    studentNameFallback: string,
    context: RequestContext,
  ): Promise<string> {
    const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (paidByValue && uuidShape.test(paidByValue)) {
      const displayName = await this.identityClient.getUserDisplayName(paidByValue, context);
      if (displayName && displayName.trim().length > 0) {
        return displayName;
      }
    } else if (paidByValue && paidByValue.trim().length > 0) {
      return paidByValue;
    }
    return studentNameFallback;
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

    // Mirror of `getReceipt()` invariant: receipts (PDF or JSON) are only
    // emitted for completed payments. Voided / refunded receipt PDFs are
    // a future C.1.6+ feature (would land alongside the renderer's
    // existing 'voided' | 'refunded' watermark cases).
    if (payment.status !== 'completed') {
      throw new BadRequestException(
        `Receipt PDF is only available for completed payments (current status: ${payment.status})`,
      );
    }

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

    // FB-0.2 — resolve the CURRENT school name for the receipt header;
    // stored invoice snapshot stays the fallback. Never throws (defensive
    // try/catch so a failure degrades to the snapshot, mirroring branding).
    const schoolNamePromise = (async (): Promise<string | null> => {
      try {
        const name = await this.identityClient.getSchoolName(schoolId, context);
        if (!name) {
          this.logger.warn(
            `getReceiptPdf: school name lookup returned no name for schoolId=${schoolId} ` +
              `— falling back to stored snapshot`,
          );
        }
        return name;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `getReceiptPdf: school name lookup failed schoolId=${schoolId}: ` +
            `${message.slice(0, 200)} — falling back to stored snapshot`,
        );
        return null;
      }
    })();

    const [invoiceTimed, brandingTimed, templateTimed, currentSchoolName] = await Promise.all([
      invoicePromise,
      brandingPromise,
      templatePromise,
      schoolNamePromise,
    ]);
    const sources = invoiceTimed.result;
    const invoice = sources.invoice;
    const brandingResult = brandingTimed.result;
    const templateResponse = templateTimed.result;
    const tAfterFanout1 = Date.now();

    // Fan-out 2: student lookup + recordedBy resolution. Both depend on
    // `invoice` (resolved above) and are best-effort — lookup failure
    // degrades the receipt rather than 5xx. Each call individually timed
    // so the spike can attribute fan-out-2 cost. FB-4.5: a multi-target
    // payment has no single student — the roll-number/IEMIS block is
    // skipped and recordedBy falls back to the joined sibling names.
    const multiStudentNames = sources.kind === 'allocation' ? sources.studentNames.join(', ') : '';
    const studentInfoStart = Date.now();
    const studentInfoPromise = (
      // Roll and IEMIS numbers identify ONE student; a receipt spanning
      // several shows none.
      sources.studentIds.length === 1
        ? this.identityClient.getStudentInfo(sources.studentIds[0], context)
        : Promise.resolve(null)
    ).then((result) => ({ result, ms: Date.now() - studentInfoStart }));

    const recordedByStart = Date.now();
    const recordedByPromise = this.resolveRecordedBy(
      payment.paidBy,
      sources.kind === 'allocation' ? multiStudentNames : sources.invoice.studentName,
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
    // The renderer's existing `payment.paidBy ?? invoice.studentName`
    // fallback continues to work for callers that don't resolve.
    const buffer = await renderReceiptToPdfBuffer({
      payment: { ...payment, paidBy: recordedBy },
      invoice: invoice && currentSchoolName ? { ...invoice, schoolName: currentSchoolName } : invoice,
      schoolName: currentSchoolName ?? undefined,
      branding: brandingResult.branding,
      urls: urlsWithOptimizedLogo,
      templateConfig,
      locale: resolvePrimaryLocale(templateConfig.labelLanguages),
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

    // 2. Check for existing pending payment for same invoice + gateway (within 60 min)
    const existingPending = await this.findPendingForInvoice(schoolId, dto.invoiceId, dto.gateway, context);
    if (existingPending && existingPending.gatewaySessionId) {
      const ageMs = Date.now() - new Date(existingPending.createdAt).getTime();
      if (ageMs < 60 * 60 * 1000) {
        this.logger.log({
          action: 'payment.duplicate_prevented',
          schoolId,
          invoiceId: dto.invoiceId,
          existingPaymentId: existingPending.paymentId,
          existingSessionId: existingPending.gatewaySessionId,
        });
        // Return the existing session's redirect info
        const callbackBase = process.env.PAYMENT_CALLBACK_URL || dto.returnUrl;
        return {
          paymentSessionId: existingPending.gatewaySessionId,
          redirectUrl: `${callbackBase}?sessionId=${existingPending.gatewaySessionId}&gateway=${dto.gateway}&amount=${dto.amount}`,
          expiresAt: new Date(new Date(existingPending.createdAt).getTime() + 30 * 60 * 1000).toISOString(),
          method: 'redirect' as const,
        };
      }
    }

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

    await this.dynamoDBClient.putItem(client, paymentEntity);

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
    );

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
      const invoice = await this.invoicesService.get(payment.schoolId, payment.invoiceId, context);
      return {
        payment: paymentDto,
        invoice: {
          id: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          status: invoice.status,
          amountDue: invoice.amountDue,
          grandTotal: invoice.grandTotal,
        },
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
        { transactionId: sessionId, amount: payment.amount, callbackData },
        gatewayConfig,
      );
    } catch (error: any) {
      this.logger.error(`Gateway verification error for ${sessionId}: ${error.message}`);
      verifyResult = {
        success: false,
        status: 'failed',
        failureReason: `Gateway error: ${error.message}`,
      };
    }

    if (verifyResult.success) {
      return this.completePayment(payment, verifyResult.gatewayTransactionId, context);
    } else if (verifyResult.status === 'pending') {
      // Still pending at gateway — return current state without updating
      const paymentDto = paymentEntityToDto(payment);
      const invoice = await this.invoicesService.get(payment.schoolId, payment.invoiceId, context);
      return {
        payment: paymentDto,
        invoice: {
          id: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          status: invoice.status,
          amountDue: invoice.amountDue,
          grandTotal: invoice.grandTotal,
        },
        receipt: null,
        status: 'failed', // report as failed for now; frontend can retry
      };
    } else {
      return this.failPayment(payment, verifyResult.failureReason, context);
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
   * Mark a pending payment as completed, apply to invoice, record ledger.
   */
  private async completePayment(
    payment: PaymentEntity,
    gatewayTransactionId: string | undefined,
    context: RequestContext,
  ): Promise<VerifyPaymentResponse> {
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
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();
    const receiptNumber = await this.sequenceService.nextReceiptNumber(
      client,
      context.tenantId,
      payment.schoolId,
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
    const invoiceEntity = await this.invoicesService.getEntity(payment.schoolId, payment.invoiceId, context);
    if (!invoiceEntity) {
      throw new NotFoundException({
        code: FinanceErrors.INVOICE_NOT_FOUND,
        message: `Invoice ${payment.invoiceId} not found`,
      });
    }

    let paymentUpdateExpr =
      'SET #status = :newStatus, paidAt = :now, receiptNumber = :receipt, updatedAt = :now, #v = #v + :one, gsi1sk = :newGsi1sk';
    const paymentExprValues: Record<string, any> = {
      ':newStatus': 'completed',
      ':now': now,
      ':receipt': receiptNumber,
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
            ConditionExpression: '#v = :currentVersion',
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
    this.eventsService.publishPaymentCompleted(
      context.tenantId,
      payment.schoolId,
      payment.paymentId,
      payment.invoiceId,
      payment.amount,
      payment.gateway,
    ).catch(err => this.logger.error(`Failed to publish PaymentCompleted: ${err.message}`));

    // Build the response DTO with post-transaction state. The Payment row's
    // version + paidAt + receiptNumber were just bumped in the transaction;
    // synthesize the in-memory shape rather than re-fetching.
    const paymentDto = paymentEntityToDto({
      ...payment,
      status: 'completed',
      paidAt: now,
      receiptNumber,
      version: payment.version + 1,
      ...(gatewayTransactionId ? { gatewayTransactionId } : {}),
      gsi1sk: GSIKeyBuilder.entitySort('PAYMENT', `completed#${now}`),
      updatedAt: now,
    });
    const invoice = await this.invoicesService.get(payment.schoolId, payment.invoiceId, context);

    return {
      payment: paymentDto,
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
      'SET #status = :newStatus, updatedAt = :now, metadata.failureReason = :reason, #v = #v + :one',
      {
        ':newStatus': 'failed',
        ':now': now,
        ':reason': reason || 'Payment verification failed',
        ':one': 1,
        ':currentVersion': payment.version,
      },
      '#v = :currentVersion',
      { '#status': 'status', '#v': 'version' },
    );

    const paymentDto = paymentEntityToDto({ ...payment, status: 'failed' });
    const invoice = await this.invoicesService.get(payment.schoolId, payment.invoiceId, context);

    return {
      payment: paymentDto,
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        status: invoice.status,
        amountDue: invoice.amountDue,
        grandTotal: invoice.grandTotal,
      },
      receipt: null,
      status: 'failed',
    };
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
    const invoiceLegs: InvoiceLeg[] = existing.applications
      ? existing.applications.filter((a): a is InvoiceLeg => a.targetType === 'invoice')
      : existing.invoiceId
        ? [{ targetType: 'invoice', invoiceId: existing.invoiceId, amount: existing.amount }]
        : [];
    const openingLegs: OpeningLeg[] = (existing.applications ?? [])
      .filter((a): a is Extract<PaymentApplication, { targetType: 'opening_balance' }> => a.targetType === 'opening_balance')
      .map(a => ({ studentId: a.studentId ?? existing.studentId, amount: a.amount }));

    return this.voidAtomically(schoolId, existing, invoiceLegs, openingLegs, reason, context);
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
          message: `Payment ${existing.paymentId} settled a previous balance but does not record whose.`,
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
    );
    const orderedStudentIds = reversal.studentIds;

    const transactItems: Parameters<DynamoDBClientService['transactWrite']>[1] = [
      {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: existing.tenantId, entityKey: existing.entityKey },
          UpdateExpression:
            'SET #status = :newStatus, updatedAt = :now, metadata.voidReason = :reason, #v = #v + :one, gsi1sk = :newGsi1sk',
          ExpressionAttributeValues: {
            ':newStatus': 'cancelled',
            ':now': now,
            ':reason': reason,
            ':one': 1,
            ':currentVersion': existing.version,
            ':newGsi1sk': GSIKeyBuilder.entitySort('PAYMENT', `cancelled#${now}`),
          },
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ConditionExpression: '#v = :currentVersion',
        },
      },
      ...reversal.items,
      this.reversalAuditPut('payment.voided', schoolId, existing, reversal.shares, {
        reason,
        refs: { receiptNumber: existing.receiptNumber ?? undefined },
        before: { status: existing.status },
        after: { status: 'cancelled' },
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
  ): Promise<{
    items: Parameters<DynamoDBClientService['transactWrite']>[1];
    studentIds: string[];
    shares: { studentId: string; amount: number; invoiceIds: string[] }[];
    adjusted?: { invoice: InvoiceEntity; newStatus: string; newAmountDue: number; newAmountCredited: number };
  }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const targets = invoiceLegs.length > 0
      ? await this.getTargetInvoiceEntities(schoolId, invoiceLegs.map(a => a.invoiceId), context)
      : [];
    if (targets.some(t => t.status === 'written_off')) {
      await assertConcessionApprover(this.identityClient, schoolId, context, 'reversal_on_written_off');
    }
    const targetById = new Map(targets.map(t => [t.invoiceId, t]));

    const openingByStudentId = new Map<string, number>();
    for (const leg of openingLegs) {
      const studentId = leg.studentId!;
      openingByStudentId.set(studentId, (openingByStudentId.get(studentId) ?? 0) + leg.amount);
    }

    const studentIds = [...new Set([...targets.map(t => t.studentId), ...openingByStudentId.keys()])];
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
        items.push(this.invoicesService.buildReversePaymentTransactItem(invoice, leg.amount, context).item);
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

    for (const [index, studentId] of studentIds.entries()) {
      const account = accounts[index];
      if (!account) {
        throw new NotFoundException({
          code: FinanceErrors.ACCOUNT_NOT_FOUND,
          message: `Billing account for student ${studentId} at school ${schoolId} not found`,
        });
      }

      const entries: Parameters<StudentAccountsService['buildCompositeLedgerTransactItems']>[1][number][] = [];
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
          description: ledger.describe('opening balance'),
          debit: 0,
          credit: -openingReversal,
        });
      }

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

    return { items, studentIds, shares, adjusted };
  }

  /**
   * One audit row per reversal, not one per student: a 20-student payment's
   * void or refund must still fit in one 100-item transaction. Each student's
   * share is kept in `after.shares`; a single-student reversal also carries
   * the studentId, so it appears in that student's audit feed.
   */
  private reversalAuditPut(
    action: 'payment.voided' | 'payment.refunded',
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

  async refund(
    schoolId: string,
    paymentId: string,
    dto: CreateRefundWithModeDto,
    context: RequestContext,
  ): Promise<Payment> {
    const priceReduced = dto.mode === 'price_reduced';
    if (priceReduced && process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED !== 'true') {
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
          'This payment settled a previous balance and has no invoice of its own, so it cannot be '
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
    if (isMultiTargetRefund && cmpMoney(dto.amount, refundable) < 0) {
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

    const refundRequest = dto.refundRequestId
      ? await this.loadExecutableRefundRequest(schoolId, existing, dto.refundRequestId, dto.amount, context)
      : undefined;
    if (!refundRequest) {
      await this.assertRefundNeedsNoApproval(existing, dto.amount, context);
    }

    const refund: RefundData = {
      id: uuid(),
      paymentId: existing.paymentId,
      amount: dto.amount,
      reason: dto.reason,
      ...(refundRequest ? { refundRequestId: refundRequest.refundId } : {}),
      status: 'completed',
      refundedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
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

    // Every refund is ONE transaction. A payment applied to several invoices
    // or to a previous balance is refunded in full (the guards above), so its
    // legs come back whole; a single-invoice payment returns what was asked.
    const invoiceLegs: InvoiceLeg[] = isMultiTargetRefund || isSplitPayment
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
      refundRequest,
    );
  }

  /**
   * FIN-7.2 — the refund request a refund carries out: approved (or being
   * processed), for this payment, and for at least the refund's amount.
   */
  private async loadExecutableRefundRequest(
    schoolId: string,
    payment: PaymentEntity,
    refundRequestId: string,
    amount: number,
    context: RequestContext,
  ): Promise<RefundRequestEntity> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const request = await this.dynamoDBClient.getItem<RefundRequestEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.refundRequest(schoolId, refundRequestId),
    );
    if (!request) {
      throw new NotFoundException({
        code: FinanceErrors.REFUND_REQUEST_NOT_FOUND,
        message: `Refund request ${refundRequestId} not found`,
        params: { refundRequestId },
      });
    }
    if (!REFUND_REQUEST_EXECUTABLE.has(request.status)) {
      throw new ConflictException({
        code: FinanceErrors.REFUND_REQUEST_NOT_APPROVED,
        message: `This refund request is ${request.status}; only an approved request can be refunded.`,
        params: { refundRequestId, status: request.status },
      });
    }
    if (request.paymentId !== payment.paymentId) {
      throw new BadRequestException({
        code: FinanceErrors.REFUND_REQUEST_PAYMENT_MISMATCH,
        message: 'This refund request is for a different payment.',
        params: { refundRequestId, requestPaymentId: request.paymentId, paymentId: payment.paymentId },
      });
    }
    if (cmpMoney(amount, request.amount) > 0) {
      throw new BadRequestException({
        code: FinanceErrors.REFUND_REQUEST_AMOUNT_EXCEEDED,
        message: `The refund (${amount}) is more than the approved request (${request.amount}).`,
        params: { refundRequestId, approvedAmount: request.amount, refundAmount: amount },
      });
    }
    // A request whose money a direct refund already returned is completed by
    // claiming that refund, not carried out a second time on an old approval.
    const claimable = findClaimableRefund(payment, request.amount);
    if (claimable) {
      throw new ConflictException({
        code: FinanceErrors.REFUND_REQUEST_ALREADY_REFUNDED,
        message:
          `A refund of ${claimable.refund.amount} on this payment was made without this request. `
          + 'Complete the request instead of refunding again.',
        params: { refundRequestId, paymentRefundId: claimable.refund.id, refundedAmount: claimable.refund.amount },
      });
    }
    if (!request.approvedBy) {
      throw new ConflictException({
        code: FinanceErrors.REFUND_REQUEST_APPROVER_MISSING,
        message: 'This refund request records no approver. Ask for a new request.',
        params: { refundRequestId, status: request.status },
      });
    }
    // FIN-7.3 — the approver is neither the requester nor the refunder.
    // Re-checked here because requests approved before FIN-7.1 may be self-approved.
    const conflict = request.approvedBy === request.requestedBy
      ? 'requester'
      : request.approvedBy === context.userId
        ? 'refunder'
        : null;
    if (conflict) {
      throw new ForbiddenException({
        code: FinanceErrors.SELF_APPROVAL,
        message: conflict === 'requester'
          ? 'This refund request was approved by the user who asked for it. Another finance user must approve it.'
          : 'You approved this refund request, so another finance user must make the refund.',
        params: { refundRequestId, conflict },
      });
    }
    return request;
  }

  /**
   * FIN-7.3 — with refund approval on for the tenant, a refund above the
   * threshold must be made from an approved request.
   */
  private async assertRefundNeedsNoApproval(payment: PaymentEntity, amount: number, context: RequestContext): Promise<void> {
    // Review HIGH-1 — counted per payment, so ten refunds of 5,000 cannot slip
    // a 50,000 refund under a 5,000 threshold.
    const refundedWithoutRequest = sumMoney(untaggedCompletedRefunds(payment), ({ refund }) => refund.amount);
    const total = addMoney(refundedWithoutRequest, amount);
    const policy = await this.identityClient.getRefundApprovalPolicy(context);
    if (!policy) {
      if (cmpMoney(total, REFUND_APPROVAL_UNKNOWN_FLOOR) <= 0) return;
      throw new ServiceUnavailableException({
        code: FinanceErrors.REFUND_APPROVAL_POLICY_UNAVAILABLE,
        message: "The school's refund approval setting could not be read. Try again shortly.",
        params: { amount, floor: REFUND_APPROVAL_UNKNOWN_FLOOR },
      });
    }
    if (!policy.enabled || cmpMoney(total, policy.threshold) <= 0) return;
    throw new ForbiddenException({
      code: FinanceErrors.REFUND_APPROVAL_REQUIRED,
      message:
        `Refunds above ${policy.threshold} on one payment need an approved refund request. `
        + 'Ask for one, and make the refund from it once another finance user approves it.',
      params: { amount, threshold: policy.threshold, refundedWithoutRequest, currency: payment.currency },
    });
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
    refundRequest?: RefundRequestEntity,
  ): Promise<Payment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    for (const leg of openingLegs) {
      if (!leg.studentId) {
        throw new BadRequestException({
          code: FinanceErrors.PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED,
          message:
            `Payment ${existing.paymentId} settled a previous balance but does not record whose, `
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
            'SET #status = :newStatus, refunds = :refunds, updatedAt = :now, #v = #v + :one',
          ExpressionAttributeValues: {
            ':newStatus': newStatus,
            ':refunds': newRefunds,
            ':now': now,
            ':one': 1,
            ':currentVersion': existing.version,
          },
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ConditionExpression: '#v = :currentVersion',
        },
      },
      ...reversal.items,
      this.reversalAuditPut('payment.refunded', schoolId, existing, reversal.shares, {
        reason: refund.reason,
        refs: {
          refundId: refund.id,
          receiptNumber: existing.receiptNumber ?? undefined,
          ...(chargeAdjustment ? { adjustmentId: chargeAdjustment.id } : {}),
        },
        before: { status: existing.status },
        after: { status: newStatus, ...(chargeAdjustment ? { mode: 'price_reduced' } : {}) },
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
      ...(refundRequest ? this.refundRequestCompletionItems(schoolId, refundRequest, refund, now, context) : []),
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
   * FIN-7.2 — completing the request in the refund's own transaction. The
   * status and version conditions make a second refund from the same request
   * (or one racing an approval change) roll back whole.
   */
  private refundRequestCompletionItems(
    schoolId: string,
    request: RefundRequestEntity,
    refund: RefundData,
    now: string,
    context: RequestContext,
  ): Parameters<DynamoDBClientService['transactWrite']>[1] {
    return [
      {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: request.tenantId, entityKey: request.entityKey },
          UpdateExpression:
            'SET #s = :completed, processedAt = :now, paymentRefundId = :refundId, updatedAt = :now, '
            + 'updatedBy = :userId, gsi1sk = :gsi1sk, #v = #v + :one',
          ConditionExpression: '#v = :currentVersion AND #s = :expectedStatus',
          ExpressionAttributeNames: { '#s': 'status', '#v': 'version' },
          ExpressionAttributeValues: {
            ':completed': 'completed',
            ':now': now,
            ':refundId': refund.id,
            ':userId': context.userId,
            ':gsi1sk': `REFUND#completed#${request.requestedAt}`,
            ':one': 1,
            ':currentVersion': request.version,
            ':expectedStatus': request.status,
          },
        },
      },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'refund_request.completed',
        subjectType: 'REFUND_REQUEST',
        subjectId: request.refundId,
        schoolId,
        studentId: request.studentId,
        amount: refund.amount,
        refs: { paymentId: request.paymentId, invoiceId: request.invoiceId, refundId: refund.id },
        before: { status: request.status },
        after: { status: 'completed', derivedFrom: 'payment.refunded' },
      }, context),
    ];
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
        { transactionId: existing.gatewaySessionId ?? paymentId, amount: existing.amount, callbackData: {} },
        gatewayConfig,
      );
    } catch (error: any) {
      this.logger.error(`Reconcile gateway error for ${paymentId}: ${error.message}`);
      return { status: existing.status, action: 'gateway_error' };
    }

    if (verifyResult.success && existing.status === 'pending') {
      await this.completePayment(existing, verifyResult.gatewayTransactionId, context);
      return { status: 'completed', action: 'completed' };
    } else if (!verifyResult.success && verifyResult.status === 'failed') {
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
    const escapeCsv = (s: string) => `"${(s || '').replace(/"/g, '""')}"`;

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

      // Batch-fetch related invoices for student name + invoice number.
      // FB-4.5: multi-target rows (invoiceId=null) are skipped here and
      // rendered with a 'multiple' invoice marker below.
      const invoiceIds = [...new Set(result.items.map(p => p.invoiceId))]
        .filter((id): id is string => !!id);
      const invoiceKeys = invoiceIds.map(id => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.invoice(schoolId, id),
      }));

      let invoiceMap: Map<string, { studentName: string; invoiceNumber: string }> = new Map();
      try {
        const invoices = await this.dynamoDBClient.batchGetItems<InvoiceEntity>(client, invoiceKeys);
        invoiceMap = new Map(
          invoices.map(inv => [inv.invoiceId, { studentName: inv.studentName, invoiceNumber: inv.invoiceNumber }]),
        );
      } catch (err: any) {
        this.logger.warn(`CSV export: failed to enrich with invoice data: ${err.message}`);
      }

      for (const entity of result.items) {
        if (totalRows >= MAX_ROWS) break;
        const enrichment = entity.invoiceId ? invoiceMap.get(entity.invoiceId) : undefined;
        // FB-4.5 — multi-target family payments have no single invoice;
        // the CSV invoice column reads `multiple (N)`.
        const invoiceCount = entity.applicationInvoiceIds?.length ?? 0;
        const settledPreviousBalance = (entity.applications ?? []).some(a => a.targetType === 'opening_balance');
        const invoiceCell = enrichment?.invoiceNumber
          || entity.invoiceId?.slice(0, 8)
          || (settledPreviousBalance
            ? (invoiceCount > 0 ? `multiple (${invoiceCount}) + previous balance` : 'previous balance')
            : `multiple (${invoiceCount})`);
        yield `${escapeCsv(entity.receiptNumber || entity.paymentId.slice(0, 8))},${escapeCsv(enrichment?.studentName || '')},${escapeCsv(invoiceCell)},${entity.amount},${escapeCsv(entity.gateway)},${escapeCsv(entity.status)},${escapeCsv(entity.paidAt || '')},${escapeCsv(entity.createdAt)}\n`;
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
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    let lastKey: ReturnType<typeof decodeCursor>;
    let pages = 0;

    do {
      const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
        client,
        'GSI1',
        gsi1pk,
        'PAYMENT#pending',
        'begins_with',
        'invoiceId = :invoiceId AND gateway = :gateway AND #status = :pending',
        { ':invoiceId': invoiceId, ':gateway': gateway, ':pending': 'pending' },
        { '#status': 'status' },
        PENDING_PAYMENT_SCAN_PAGE_SIZE,
        // Newest first: gsi1sk sorts on createdAt, the caller only acts on a
        // session younger than 60 minutes, and the page cap must truncate the
        // OLDEST rows — scanning forward would reproduce the starvation the
        // Limit caused.
        false,
        lastKey,
      );

      // A voided payment keeps its `PAYMENT#pending#...` gsi1sk, so the key
      // prefix alone does not prove the row is still pending. Re-assert the
      // attribute rather than trusting the index.
      const match = result.items.find(payment => payment.status === 'pending');
      if (match) return match;

      lastKey = decodeCursor(result.lastEvaluatedKey);
      pages++;
    } while (lastKey && pages < PENDING_PAYMENT_SCAN_MAX_PAGES);

    return null;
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
