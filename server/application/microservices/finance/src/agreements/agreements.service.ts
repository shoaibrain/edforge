/**
 * AgreementsService — EPIC-FB Sprints FB-2.3/2.4/2.5 (draft CRUD) +
 * FB-3.5 (activation locks) + FB-3.6 (versioning of active agreements).
 *
 * Mirrors fee-structures idioms: tenant-scoped DDB client, transactWrite
 * for multi-row atomicity, AuditLoggerService + FinanceEventsService on
 * every state change, versioning via new-row + supersede.
 *
 * Version semantics (FB-2.4 recorded choice): fee-structures uses ONE
 * `version` field as both the optimistic-concurrency token and the
 * financial version counter (in-place edits do `#v = #v + 1`; financial
 * changes create a new row at version+1). Agreements mirror that exactly —
 * every in-place write (draft edit, activation, cancel, non-financial
 * active edit) bumps `version` so stale-body writes are detectable, and
 * FB-3.6 financial changes on an ACTIVE agreement create a NEW row at
 * version+1. The superseded row's `version` is left untouched so invoice
 * provenance pins (`agreementId` + `agreementVersion`) stay resolvable.
 * Financial terms of a given agreementId are immutable from activation
 * onward, so the id alone identifies the priced terms.
 */

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { matchStudents, searchableStudents } from '../common/search/finance-search';
import { searchTerm, localIsoDate } from '@app/common-utils';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FeeStructuresService } from '../fee-structures/fee-structures.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { resolveTenantCurrency } from '../common/utils/tenant-currency';
import { feeRestrictsEnrollmentType, toFeeEnrollmentType } from '../fee-structures/fee-applicability';
import { calendarMonthOf, type CalendarSystem } from '../invoices/invoice-totals';
import { addDays, daysBetween } from '../common/utils/school-days';
import {
  computeStandard, matchesAgreementStanding, sortAgreementRows, summarizeAgreementRows,
  type AgreementListSort, type AgreementStanding, type ListRowFacts, type SummaryRow,
} from './agreement-reports';
import { readBilledMonths } from '../common/services/billed-months';
import { assertConcessionApprover } from '../common/utils/concession-approver';
import {
  AgreementActiveLockEntity,
  AgreementAuditEntity,
  AgreementMemberEntity,
  BillingAgreementEntity,
  agreementAuditFor,
  agreementChainIdOf,
  agreementGsi1sk,
  agreementTermsVersionOf,
  createAgreementActiveLockEntity,
  createAgreementMemberEntity,
  createBillingAgreementEntity,
} from '../common/entities/billing-agreement.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  decodeCursor,
} from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { refundWouldStrandMoney } from '../payments/payment-shape';
import { billingAgreementEntityToDto } from '../common/mappers/billing-agreement.mapper';
import { isInvoiceOverdue } from '../common/mappers/invoice.mapper';
import { FinanceErrors } from '../common/errors/finance-errors';
import type { ActivateAgreementDtoZ, CancelAgreementDtoZ, EndAgreementDtoZ } from '../common/dto/zod-dtos';
import { AuditLoggerService, AuditAction } from '@app/logger';
import { agreementDateRefusal, agreementDateWarnings } from '@aibrains/shared-types';
import type {
  AgreementAuditEntry,
  AgreementDateWarning,
  AgreementDetailStudent,
  AgreementRelatedInvoice,
  AgreementStandard,
  AgreementStatus,
  AgreementStudentProgress,
  AgreementsSummary,
  PreviewAgreementStandardDto,
  BillingAgreement,
  BillingAgreementDetail,
  BillingAgreementListCounts,
  BillingAgreementListItem,
  StudentAgreementSummaryItem,
  StudentAgreementSummaryResponse,
  CreateBillingAgreementDto,
  UpdateBillingAgreementDto,
} from '@aibrains/shared-types';
import { isStudentAtSchool } from '../common/utils/student-school';

// ============================================================================
// Transition matrix — enforced centrally (FB-2.4)
// ============================================================================

export const AGREEMENT_TRANSITIONS: Record<AgreementStatus, AgreementStatus[]> = {
  draft: ['active', 'cancelled'],
  active: ['cancelled', 'expired', 'superseded'],
  expired: [],
  cancelled: [],
  superseded: [],
};

export function assertAgreementTransition(from: AgreementStatus, to: AgreementStatus): void {
  if (!AGREEMENT_TRANSITIONS[from]?.includes(to)) {
    throw new ConflictException({
      code: FinanceErrors.AGREEMENT_INVALID_TRANSITION,
      message: `Cannot transition agreement from '${from}' to '${to}'.`,
      from,
      to,
    });
  }
}

/**
 * Server-side re-assert of the schema's cross-field invariants (FB-2.3).
 * The Zod schemas enforce these on full payloads; partial PATCHes are
 * validated here against the MERGED entity, and defense-in-depth covers
 * internal callers that bypass the HTTP pipe.
 */
export function assertAgreementInvariants(a: {
  studentIds: string[];
  agreementType: string;
  terms: BillingAgreementEntity['terms'];
  effectiveFrom: string;
  effectiveTo: string;
  coveredFeeTypes?: string[];
}): void {
  if (a.effectiveFrom >= a.effectiveTo) {
    throw new BadRequestException({
      code: FinanceErrors.AGREEMENT_DATE_ORDER,
      message: `effectiveFrom (${a.effectiveFrom}) must be strictly before effectiveTo (${a.effectiveTo}).`,
      field: 'effectiveTo',
      effectiveFrom: a.effectiveFrom,
      effectiveTo: a.effectiveTo,
    });
  }
  if (a.terms.agreementType !== a.agreementType) {
    throw new BadRequestException(
      `terms.agreementType (${a.terms.agreementType}) must match agreementType (${a.agreementType}).`,
    );
  }
  const studentIdSet = new Set(a.studentIds);
  if (a.terms.agreementType === 'fixed_total') {
    const sum = a.terms.allocation.reduce((s, entry) => s + entry.amount, 0);
    if (Math.abs(sum - a.terms.totalAmount) > 0.01) {
      throw new BadRequestException(
        `Sum of allocation[].amount (${sum}) must equal terms.totalAmount (${a.terms.totalAmount}).`,
      );
    }
    const allocationIds = a.terms.allocation.map((entry) => entry.studentId);
    if (new Set(allocationIds).size !== allocationIds.length) {
      throw new BadRequestException('allocation[].studentId entries must be distinct.');
    }
    const allocationIdSet = new Set(allocationIds);
    if (
      a.studentIds.some((id) => !allocationIdSet.has(id)) ||
      allocationIds.some((id) => !studentIdSet.has(id))
    ) {
      throw new BadRequestException(
        'allocation[].studentId must cover exactly the agreement studentIds.',
      );
    }
  } else {
    const seenPairs = new Set<string>();
    for (const line of a.terms.lines) {
      if (!studentIdSet.has(line.studentId)) {
        throw new BadRequestException(
          `terms.lines studentId ${line.studentId} is not in the agreement studentIds.`,
        );
      }
      // Round-3 C2 — P2-1 parity with the Zod schema: generation prices
      // per_student lines by feeType match; a feeType-less lump-sum line
      // would suppress covered fees while appending nothing (silent
      // under-billing). Required until a lump-sum pricing rule ships.
      if (line.feeType === undefined) {
        throw new BadRequestException(
          `terms.lines feeType is required for student ${line.studentId} (lump-sum lines are not priceable yet).`,
        );
      }
      // Round-3 C2 — extraneous-line parity: a line whose feeType is not
      // covered never matches at generation — a dead line whose negotiated
      // amount silently never bills (negotiated-amount drift).
      if (a.coveredFeeTypes && !a.coveredFeeTypes.includes(line.feeType)) {
        throw new BadRequestException(
          `terms.lines feeType '${line.feeType}' for student ${line.studentId} is not in coveredFeeTypes — the line would never price at generation.`,
        );
      }
      // Review F6 — two lines for the same (studentId, feeType) would
      // both match at generation time and double-price the pair.
      const pairKey = `${line.studentId}|${line.feeType}`;
      if (seenPairs.has(pairKey)) {
        throw new BadRequestException(
          `terms.lines duplicates the (studentId, feeType) pair (${line.studentId}, ${line.feeType}).`,
        );
      }
      seenPairs.add(pairKey);
    }
    // Review F1 — completeness re-assert against the MERGED entity: a
    // partial PATCH that changes terms without coveredFeeTypes bypasses
    // the Zod-level check (the schema can't see the stored fee types).
    if (a.coveredFeeTypes) {
      const missing: string[] = [];
      for (const studentId of a.studentIds) {
        for (const feeType of a.coveredFeeTypes) {
          if (!seenPairs.has(`${studentId}|${feeType}`)) {
            missing.push(`(${studentId}, ${feeType})`);
          }
        }
      }
      if (missing.length > 0) {
        throw new BadRequestException(
          'per_student terms must carry a line for every (studentId, feeType) pair in '
          + `studentIds × coveredFeeTypes. Missing: ${missing.slice(0, 5).join(', ')}`
          + (missing.length > 5 ? ` and ${missing.length - 5} more.` : '.'),
        );
      }
    }
  }
}

/**
 * FIN-AG.1 (AG-D8): refuse a term that breaks a hard date rule (400 with the
 * rule's code), and hold one more than two years from the school's today
 * until the caller acknowledges it (409 AGREEMENT_DATE_WARNING). Returns the
 * acknowledged warnings for the audit line.
 */
export function assertAgreementDates(
  a: { effectiveFrom: string; effectiveTo: string },
  today: string,
  acknowledgeDateWarning: boolean | undefined,
): AgreementDateWarning[] {
  const refusal = agreementDateRefusal(a, today);
  if (refusal) {
    throw new BadRequestException({
      code: refusal.code,
      message: refusal.message,
      field: refusal.field,
      effectiveFrom: a.effectiveFrom,
      effectiveTo: a.effectiveTo,
      ...(refusal.termDays !== undefined && { termDays: refusal.termDays }),
      ...(refusal.code === 'AGREEMENT_ALREADY_ENDED' && { today }),
    });
  }
  const warnings = agreementDateWarnings(a, today);
  if (warnings.length > 0 && acknowledgeDateWarning !== true) {
    throw new ConflictException({
      code: FinanceErrors.AGREEMENT_DATE_WARNING,
      message: `${warnings.map((w) => w.message).join(' ')} Check the dates, or re-submit with acknowledgeDateWarning: true.`,
      warnings,
    });
  }
  return warnings;
}

/** Fields whose change on an ACTIVE agreement forces a new version (FB-3.6). */
const FINANCIAL_FIELDS: Array<keyof UpdateBillingAgreementDto> = [
  'agreementType',
  'terms',
  'coveredFeeTypes',
  'studentIds',
  'effectiveFrom',
  'effectiveTo',
  'billingFrequency',
  'currency',
];

export interface AgreementInvoiceConflict {
  invoiceId: string;
  invoiceNumber: string;
  grandTotal: number;
  matchedFeeTypes: string[];
  /** FIN-AG.7 — a standard draft; issuing it after activation is refused (AGREEMENT_COVERS_DRAFT). */
  isDraft?: boolean;
}

/** Descriptor for mapping TransactWriteItems CancellationReasons back to intent. */
interface TransactItemDescriptor {
  kind: 'agreement' | 'pointer-put' | 'pointer-delete' | 'lock-put' | 'lock-update' | 'lock-delete' | 'audit';
  studentId?: string;
}

const OPEN_INVOICE_STATUSES = ['draft', 'issued', 'partially_paid', 'overdue'];

/** FIN-AG.10 — an invoice in these statuses has billed nothing. */
const UNBILLED_INVOICE_STATUSES = new Set(['draft', 'cancelled']);

/** Each student's amount under the terms: their allocation, or the sum of their lines. */
function studentAmounts(terms: BillingAgreementEntity['terms']): Map<string, number> {
  const out = new Map<string, number>();
  if (terms.agreementType === 'fixed_total') {
    for (const e of terms.allocation) out.set(e.studentId, (out.get(e.studentId) ?? 0) + e.amount);
  } else {
    for (const l of terms.lines) out.set(l.studentId, (out.get(l.studentId) ?? 0) + l.amount);
  }
  return out;
}

const GSI1_COUNT_PAGE_SIZE = 200;
const GSI1_COUNT_MAX_PAGES = 50;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** What to refund when an agreement ends with money paid ahead; a plan only, see `paidAheadRefundPlan`. */
export interface PaidAheadRefundPlan {
  lines: Array<{ paymentId: string; invoiceId: string; amount: number }>;
  shortfall: number;
}

/** #1489 — in force today, or its students still billed by the version it replaces from a later date. */
function inForceOn(entity: BillingAgreementEntity, today: string): boolean {
  return entity.effectiveFrom <= today || (entity.predecessorPricesUntil !== undefined && entity.predecessorPricesUntil >= today);
}

/** FIN-AG.10 — an invoice of this chain that billed the agreement's prices. */
function billedByChain(inv: InvoiceEntity, chainId: string): boolean {
  return inv.agreementChainId === chainId
    && (inv as { isActive?: boolean }).isActive !== false
    && !UNBILLED_INVOICE_STATUSES.has(inv.status);
}

/**
 * The total of the lines this agreement priced on an invoice, and the part of
 * the invoice's paid and owed amounts they carry. Payments land on the
 * invoice, not on a line (there is no line-level allocation), so amountPaid
 * and amountDue are pro-rated by the agreement lines' share of grandTotal. A
 * written-off invoice owes nothing.
 */
function agreementInvoiceFigures(inv: InvoiceEntity): { share: number; paid: number; outstanding: number } {
  const share = (inv.lineItems ?? []).filter((li) => li.agreementId).reduce((s, li) => s + li.total, 0);
  const ratio = inv.grandTotal > 0 ? Math.min(1, share / inv.grandTotal) : 0;
  return {
    share,
    paid: round2((inv.amountPaid ?? 0) * ratio),
    outstanding: inv.status === 'written_off' ? 0 : round2(Math.max(0, inv.amountDue ?? 0) * ratio),
  };
}

/** A student's share and what the given billed invoices of the chain charged and collected of it. */
function studentProgress(allocation: number, billedInvoices: InvoiceEntity[]): AgreementStudentProgress {
  let billed = 0;
  let paid = 0;
  let outstanding = 0;
  for (const inv of billedInvoices) {
    const figures = agreementInvoiceFigures(inv);
    billed += figures.share;
    paid += figures.paid;
    outstanding += figures.outstanding;
  }
  return {
    allocation: round2(allocation),
    billed: round2(billed),
    paid: round2(paid),
    outstanding: round2(outstanding),
    notYetBilled: round2(Math.max(0, allocation - billed)),
    invoiceCount: billedInvoices.length,
  };
}

// Review F2 — per-student GSI2 invoice scans paginate to exhaustion with
// this page size and a hard safety cap (2,500 rows) before aborting to
// manual review.
const GSI2_INVOICE_SCAN_PAGE_SIZE = 100;
const GSI2_INVOICE_SCAN_MAX_PAGES = 25;

@Injectable()
export class AgreementsService {
  private readonly logger = new Logger(AgreementsService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: FinanceEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly feeStructuresService: FeeStructuresService,
    @Optional() private readonly tenantSettings?: TenantSettingsService,
  ) {}

  // ==========================================================================
  // FB-2.3 — create (always draft) / get / list
  // ==========================================================================

  async create(
    schoolId: string,
    dto: CreateBillingAgreementDto,
    context: RequestContext,
  ): Promise<BillingAgreement> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const schoolExists = await this.identityClient.validateSchoolExists(schoolId, context);
    if (!schoolExists) {
      throw new NotFoundException(`School ${schoolId} not found`);
    }

    const currency = await resolveTenantCurrency(this.identityClient, dto.currency, context);

    assertAgreementInvariants(dto);
    const dateWarnings = assertAgreementDates(dto, await this.schoolToday(context), dto.acknowledgeDateWarning);
    await this.validateEnrollment(dto.studentIds, schoolId, context);
    if (dto.familyId) {
      await this.validateFamilyMembership(dto.familyId, dto.studentIds, schoolId, context);
    }
    await this.assertNoAdvisoryOverlap(
      client,
      schoolId,
      dto.studentIds,
      dto.effectiveFrom,
      dto.effectiveTo,
      context,
    );

    const entity = createBillingAgreementEntity(context.tenantId, schoolId, { ...dto, currency }, context.userId);
    const tableName = this.dynamoDBClient.getTableName();

    // Agreement + one pointer per student in ONE transactWrite — a partial
    // write would leave the resolver/overlap queries blind to members.
    await this.dynamoDBClient.transactWrite(client, [
      { Put: { TableName: tableName, Item: entity as any } },
      ...dto.studentIds.map((studentId) => ({
        Put: {
          TableName: tableName,
          Item: createAgreementMemberEntity(
            context.tenantId,
            schoolId,
            studentId,
            {
              agreementId: entity.agreementId,
              status: 'draft',
              effectiveFrom: entity.effectiveFrom,
              effectiveTo: entity.effectiveTo,
            },
            context.userId,
          ) as any,
        },
      })),
      { Put: { TableName: tableName, Item: agreementAuditFor(context.tenantId, entity, 'created', this.actor(context)) as any } },
    ]);

    this.eventsService
      .publishAgreementCreated(context.tenantId, schoolId, entity.agreementId, entity.title)
      .catch((err) => this.logger.error(`Failed to publish AgreementCreated: ${err.message}`));

    this.auditLogger.log(
      AuditAction.AGREEMENT_CREATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'AGREEMENT', id: entity.agreementId, name: entity.title },
      {
        schoolId,
        agreementType: entity.agreementType,
        currency: entity.currency,
        effectiveFrom: entity.effectiveFrom,
        effectiveTo: entity.effectiveTo,
        studentCount: entity.studentIds.length,
        familyId: entity.familyId,
        ...(dateWarnings.length > 0 && { acknowledgedDateWarnings: dateWarnings }),
      },
    );

    return billingAgreementEntityToDto(entity, await this.schoolToday(context));
  }

  async get(
    schoolId: string,
    agreementId: string,
    context: RequestContext,
  ): Promise<BillingAgreement> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.loadAgreement(client, context.tenantId, schoolId, agreementId);
    if (!entity) {
      throw new NotFoundException({
        code: FinanceErrors.AGREEMENT_NOT_FOUND,
        message: `Agreement ${agreementId} not found`,
      });
    }
    return billingAgreementEntityToDto(entity, await this.schoolToday(context));
  }

  /**
   * School-scoped agreement list (GSI1, key-level status prefix).
   *
   * `status=active` / `status=expired` (lazy expiry — see NOTE-A below) and
   * `search` (a student name or number, matched on the school roster against
   * the agreement's students) are in-memory predicates read through
   * common-utils `queryMatches`, so a page fills to `limit`; `partial` marks
   * a page cut short by the read budget.
   */
  async list(
    schoolId: string,
    context: RequestContext,
    options: {
      status?: AgreementStatus;
      familyId?: string;
      search?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{
    items: BillingAgreementListItem[];
    lastEvaluatedKey?: string;
    hasMore: boolean;
    partial?: boolean;
    summary?: BillingAgreementListCounts;
  }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    // FIN-AG.14 — school-wide, independent of the page's filters; first page only.
    const counts = async () => (options.cursor ? {} : { summary: await this.listCounts(client, gsi1pk, context) });
    const term = searchTerm(options.search);
    const matched = term
      ? new Set(matchStudents(
        await searchableStudents(
          () => this.identityClient.getStudentDirectoryBySchool(schoolId, context),
          this.dynamoDBClient, client, context.tenantId, schoolId,
        ),
        term,
      ).map((m) => m.id))
      : undefined;
    if (matched && matched.size === 0) return { items: [], hasMore: false, ...(await counts()) };

    // Status filter is key-level (gsi1sk = AGREEMENT#{status}#{effectiveFrom}).
    // Review NOTE-A: 'expired' is lazy/display-only — rows past effectiveTo
    // are STORED as 'active' (no background job flips them), so a key-level
    // AGREEMENT#expired# prefix matches nothing, forever. Instead:
    //   - status=expired → query the ACTIVE prefix and keep only rows the
    //     mapper presents as expired (effectiveTo < today);
    //   - status=active  → post-filter the inverse, so a lapsed agreement
    //     stops appearing in active-filtered lists.
    // The unfiltered list is unchanged (mapper already presents
    // lapsed-active rows as expired).
    const keyStatus = options.status === 'expired' ? 'active' : options.status;
    const skPrefix = keyStatus ? `AGREEMENT#${keyStatus}#` : 'AGREEMENT#';

    const filterParts: string[] = ['isActive <> :false'];
    const filterValues: Record<string, any> = { ':false': false };
    if (options.familyId) {
      filterParts.push('familyId = :familyId');
      filterValues[':familyId'] = options.familyId;
    }

    const presented = options.status === 'active' || options.status === 'expired' ? options.status : undefined;
    const presentedOn = presented ? await this.schoolToday(context) : undefined;
    const result = await queryGSIMatches<BillingAgreementEntity>(this.dynamoDBClient, client, 'GSI1', gsi1pk, {
      skPrefix,
      filterExpression: filterParts.join(' AND '),
      expressionAttributeValues: filterValues,
      match: (entity) =>
        (!presented || billingAgreementEntityToDto(entity, presentedOn).status === presented) &&
        (!matched || (entity.studentIds ?? []).some((id) => matched.has(id))),
      limit: options.limit || 50,
      cursor: options.cursor,
    });

    const [items, summary] = await Promise.all([this.listRows(client, schoolId, result.items, context), counts()]);
    return { ...result, items, ...summary };
  }

  /**
   * The list page's rows: each agreement with its students' names and, once
   * it has priced invoices, what its chain billed, collected and is still
   * owed, with the same per-invoice arithmetic as the detail read. One roster
   * read per page; a draft has never priced an invoice and a superseded
   * version's invoices belong to its successor, so neither reads invoices.
   */
  private async listRows(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    entities: BillingAgreementEntity[],
    context: RequestContext,
  ): Promise<BillingAgreementListItem[]> {
    if (entities.length === 0) return [];
    // Names are a convenience on the list: a roster outage leaves them out, never the list.
    const rosterRead = Promise.resolve()
      .then(() => this.identityClient.getStudentDirectoryBySchool(schoolId, context))
      .catch((err) => {
        this.logger.warn(`Agreement list: student directory unavailable, names left out: ${(err as Error)?.message}`);
        return new Map() as Awaited<ReturnType<IdentityClientService['getStudentDirectoryBySchool']>>;
      });
    const [roster, known] = await Promise.all([
      rosterRead,
      searchableStudents(() => rosterRead, this.dynamoDBClient, client, context.tenantId, schoolId),
    ]);
    const today = await this.schoolToday(context);
    const standardOf = this.standardResolver(schoolId, context);

    return Promise.all(entities.map(async (entity) => {
      const studentNames = entity.studentIds.map((studentId) => {
        const name = (roster.get(studentId) ?? known.get(studentId))?.fullName;
        return name ? { studentId, name } : { studentId };
      });
      const standard = entity.status === 'superseded' ? undefined : await standardOf(entity);
      const dto: BillingAgreementListItem = { ...billingAgreementEntityToDto(entity, today), studentNames, ...(standard ? { standard } : {}) };
      // A superseded version shares its chain's invoices with the version that
      // replaced it; the figures go on the current version only, as in the student summary.
      if (entity.status === 'draft' || entity.status === 'superseded') return dto;

      const chainId = agreementChainIdOf(entity);
      let billed = 0;
      let collected = 0;
      let outstanding = 0;
      let lateInvoiceCount = 0;
      let arrears = 0;
      for (const studentId of entity.studentIds) {
        const invoices = await this.queryStudentInvoicesExhaustive(
          client,
          studentId,
          'schoolId = :schoolId AND agreementChainId = :chainId',
          { ':schoolId': schoolId, ':chainId': chainId },
          undefined,
          context,
        );
        for (const invoice of invoices.filter((inv) => billedByChain(inv, chainId))) {
          const figures = agreementInvoiceFigures(invoice);
          billed += figures.share;
          collected += figures.paid;
          outstanding += figures.outstanding;
          if (figures.outstanding > 0 && isInvoiceOverdue(invoice, today)) {
            lateInvoiceCount += 1;
            arrears += figures.outstanding;
          }
        }
      }
      if (billed === 0) return dto;
      return {
        ...dto,
        figures: {
          billed: round2(billed), collected: round2(collected), outstanding: round2(outstanding), lateInvoiceCount,
          ...(arrears > 0 ? { arrears: round2(arrears) } : {}),
        },
      };
    }));
  }

  /**
   * Student-scoped read (`GET /finance/students/{studentId}/agreements`).
   * Pointer rows via GSI2, hydrated to agreement rows; optional status
   * filter applies to the PRESENTED (lazy-expiry-flipped) status.
   */
  async listForStudent(
    studentId: string,
    schoolId: string,
    context: RequestContext,
    options: { status?: AgreementStatus } = {},
  ): Promise<{ items: BillingAgreement[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const pointers = await this.dynamoDBClient.queryGSI<AgreementMemberEntity>(
      client,
      'GSI2',
      GSIKeyBuilder.studentScope(context.tenantId, studentId),
      'AGREEMENT#',
      'begins_with',
      undefined,
      undefined,
      undefined,
      100,
      true,
    );

    const agreementIds = [
      ...new Set(
        pointers.items.filter((p) => p.schoolId === schoolId).map((p) => p.agreementId),
      ),
    ];
    if (agreementIds.length === 0) return { items: [] };

    const agreements = await this.dynamoDBClient.batchGetItems<BillingAgreementEntity>(
      client,
      agreementIds.map((id) => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.agreement(schoolId, id),
      })),
    );

    const today = await this.schoolToday(context);
    const items = agreements
      .filter((a) => a.isActive !== false)
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
      .map((entity) => billingAgreementEntityToDto(entity, today))
      .filter((dto) => (options.status ? dto.status === options.status : true));

    return { items };
  }

  // ==========================================================================
  // FB-2.4 — draft update + cancel · FB-3.6 — versioning of active agreements
  // ==========================================================================

  async update(
    schoolId: string,
    agreementId: string,
    dto: UpdateBillingAgreementDto,
    context: RequestContext,
  ): Promise<BillingAgreement> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.loadAgreement(client, context.tenantId, schoolId, agreementId);
    if (!existing) {
      throw new NotFoundException({
        code: FinanceErrors.AGREEMENT_NOT_FOUND,
        message: `Agreement ${agreementId} not found`,
      });
    }

    this.assertVersionMatch(existing, dto.version);

    if (existing.status !== 'draft' && existing.status !== 'active') {
      // Terminal states immutable (FB-2.4 transition matrix).
      throw new ConflictException({
        code: FinanceErrors.AGREEMENT_INVALID_TRANSITION,
        message: `Agreement in terminal status '${existing.status}' cannot be edited.`,
      });
    }

    const changedFields = Object.keys(dto).filter(
      (key) =>
        key !== 'version' &&
        key !== 'acknowledgeDateWarning' &&
        key !== 'reason' &&
        (dto as Record<string, unknown>)[key] !== undefined,
    );
    const financialChanges = changedFields.filter((f) =>
      (FINANCIAL_FIELDS as string[]).includes(f),
    );

    if (existing.status === 'active' && financialChanges.length > 0) {
      await assertConcessionApprover(this.identityClient, schoolId, context, 'agreement_activate');
      return this.versionActiveAgreement(client, schoolId, existing, dto, changedFields, context);
    }

    // Draft: everything edits in place (drafts are cheap — FB-2.4).
    // Active: only non-financial fields reach here (title/payer/notes/familyId).
    const merged = this.mergeEntity(existing, dto, context);
    assertAgreementInvariants(merged);
    // A stored row's dates are re-checked only when this edit changes them:
    // a title fix on an already mis-dated agreement is left alone (FIN-AG.3 reports it).
    const datesChanged = dto.effectiveFrom !== undefined || dto.effectiveTo !== undefined;
    const dateWarnings = datesChanged
      ? assertAgreementDates(merged, await this.schoolToday(context), dto.acknowledgeDateWarning)
      : [];

    if (dto.studentIds !== undefined) {
      await this.validateEnrollment(merged.studentIds, schoolId, context);
    }
    if (merged.familyId && (dto.familyId !== undefined || dto.studentIds !== undefined)) {
      await this.validateFamilyMembership(merged.familyId, merged.studentIds, schoolId, context);
    }

    const tableName = this.dynamoDBClient.getTableName();
    const items: any[] = [];
    const descriptors: TransactItemDescriptor[] = [];

    items.push({
      Put: {
        TableName: tableName,
        Item: merged as any,
        ConditionExpression: 'version = :expectedVersion AND #st = :expectedStatus',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':expectedVersion': existing.version,
          ':expectedStatus': existing.status,
        },
      },
    });
    descriptors.push({ kind: 'agreement' });

    // Pointer reconcile (FB-2.4): rewrite when membership or the dates
    // duplicated into the pointer rows changed; delete removed members.
    const pointersDirty = dto.studentIds !== undefined || datesChanged;
    if (pointersDirty) {
      const mergedSet = new Set(merged.studentIds);
      for (const removed of existing.studentIds.filter((id) => !mergedSet.has(id))) {
        items.push({
          Delete: {
            TableName: tableName,
            Key: {
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.agreementMember(schoolId, removed, agreementId),
            },
          },
        });
        descriptors.push({ kind: 'pointer-delete', studentId: removed });
      }
      for (const studentId of merged.studentIds) {
        items.push(
          this.buildPointerPut(tableName, schoolId, studentId, merged, context),
        );
        descriptors.push({ kind: 'pointer-put', studentId });
      }
    }

    items.push({
      Put: {
        TableName: tableName,
        Item: agreementAuditFor(context.tenantId, merged, 'updated', this.actor(context), {
          reason: `Edited: ${changedFields.join(', ')}`,
          occurredAt: merged.updatedAt,
        }) as any,
      },
    });
    descriptors.push({ kind: 'audit' });

    await this.executeTransact(client, items, descriptors);

    this.auditLogger.log(
      AuditAction.AGREEMENT_UPDATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'AGREEMENT', id: agreementId, name: merged.title },
      {
        schoolId,
        updatedFields: changedFields,
        status: existing.status,
        ...(dateWarnings.length > 0 && { acknowledgedDateWarnings: dateWarnings }),
      },
    );

    return billingAgreementEntityToDto(merged, await this.schoolToday(context));
  }

  async cancel(
    schoolId: string,
    agreementId: string,
    dto: CancelAgreementDtoZ,
    context: RequestContext,
  ): Promise<BillingAgreement> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.loadAgreement(client, context.tenantId, schoolId, agreementId);
    if (!existing) {
      throw new NotFoundException({
        code: FinanceErrors.AGREEMENT_NOT_FOUND,
        message: `Agreement ${agreementId} not found`,
      });
    }

    this.assertVersionMatch(existing, dto.version);
    assertAgreementTransition(existing.status, 'cancelled');
    const wasActive = existing.status === 'active';
    const now = new Date().toISOString();

    const cancelled: BillingAgreementEntity = {
      ...existing,
      status: 'cancelled',
      version: existing.version + 1,
      statusHistory: [
        ...(existing.statusHistory ?? []),
        {
          from: existing.status,
          to: 'cancelled',
          changedAt: now,
          changedBy: context.userId,
          reason: dto.reason,
        },
      ],
      gsi1sk: agreementGsi1sk('cancelled', existing.effectiveFrom),
      updatedAt: now,
      updatedBy: context.userId,
    };

    const tableName = this.dynamoDBClient.getTableName();
    const items: any[] = [];
    const descriptors: TransactItemDescriptor[] = [];

    items.push({
      Put: {
        TableName: tableName,
        Item: cancelled as any,
        ConditionExpression: 'version = :expectedVersion AND #st = :expectedStatus',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':expectedVersion': existing.version,
          ':expectedStatus': existing.status,
        },
      },
    });
    descriptors.push({ kind: 'agreement' });

    for (const studentId of existing.studentIds) {
      items.push(this.buildPointerPut(tableName, schoolId, studentId, cancelled, context));
      descriptors.push({ kind: 'pointer-put', studentId });
    }

    if (wasActive) {
      // FB-3.5(4): cancelling an active agreement frees the per-student
      // activation locks in the same transact. Condition tolerates an
      // already-TTL-cleared lock but refuses to delete another agreement's.
      for (const studentId of existing.studentIds) {
        items.push({
          Delete: {
            TableName: tableName,
            Key: {
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.agreementActiveLock(schoolId, studentId),
            },
            ConditionExpression:
              'attribute_not_exists(entityKey) OR agreementId = :agreementId',
            ExpressionAttributeValues: { ':agreementId': agreementId },
          },
        });
        descriptors.push({ kind: 'lock-delete', studentId });
      }
    }

    await this.cutPredecessor(client, schoolId, existing, context, items, descriptors);

    items.push({
      Put: {
        TableName: tableName,
        Item: agreementAuditFor(context.tenantId, cancelled, 'cancelled', this.actor(context), { reason: dto.reason, occurredAt: now }) as any,
      },
    });
    descriptors.push({ kind: 'audit' });

    await this.executeTransact(client, items, descriptors);

    this.eventsService
      .publishAgreementCancelled(context.tenantId, schoolId, agreementId, existing.status)
      .catch((err) => this.logger.error(`Failed to publish AgreementCancelled: ${err.message}`));

    this.auditLogger.log(
      AuditAction.AGREEMENT_CANCELLED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'AGREEMENT', id: agreementId, name: existing.title },
      { schoolId, previousStatus: existing.status, reason: dto.reason },
    );

    return billingAgreementEntityToDto(cancelled, await this.schoolToday(context));
  }

  /**
   * #1493 — end an agreement after settling it. Refused (409
   * AGREEMENT_HAS_OPEN_BALANCE, with each invoice's open share) while an
   * invoice the chain priced still owes: any invoice for an end now, an
   * overdue one for a scheduled end. `mistake` only while the chain priced
   * no invoice. Money paid past the end (collected less the agreement's worth
   * up to `endsOn`, pro-rata by days of the term) needs a refund-or-keep
   * choice (409 PAID_AHEAD_DECISION_REQUIRED), recorded with the end; the
   * refund itself is made through the refund flow. An end after today keeps
   * the agreement active and shortens its term to `endsOn`, so later bills
   * go back to standard.
   */
  async end(
    schoolId: string,
    agreementId: string,
    dto: EndAgreementDtoZ,
    context: RequestContext,
  ): Promise<{ agreement: BillingAgreement; endsOn: string; scheduled: boolean; paidAhead: { amount: number; action?: 'refund' | 'keep' }; refundPlan?: PaidAheadRefundPlan }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.loadAgreement(client, context.tenantId, schoolId, agreementId);
    if (!existing) {
      throw new NotFoundException({ code: FinanceErrors.AGREEMENT_NOT_FOUND, message: `Agreement ${agreementId} not found` });
    }
    this.assertVersionMatch(existing, dto.version);
    const today = await this.schoolToday(context);
    const endsOn = dto.mode === 'mistake' ? today : dto.mode === 'termEnd' ? existing.effectiveTo : dto.endsOn;
    if (!endsOn || endsOn < existing.effectiveFrom || endsOn > existing.effectiveTo) {
      throw new BadRequestException({
        code: FinanceErrors.INVALID_DATE_RANGE,
        message: `endsOn must be a date from ${existing.effectiveFrom} to ${existing.effectiveTo}`,
      });
    }
    const scheduled = dto.mode !== 'mistake' && endsOn > today;
    if (scheduled && existing.status !== 'active') assertAgreementTransition(existing.status, 'active');
    if (!scheduled) assertAgreementTransition(existing.status, 'cancelled');

    const chainId = agreementChainIdOf(existing);
    const chainStudents = [...new Set([existing, ...(await this.loadChain(client, schoolId, chainId, context))].flatMap((a) => a.studentIds ?? []))];
    const invoices: InvoiceEntity[] = [];
    for (const studentId of chainStudents) {
      invoices.push(...(await this.queryStudentInvoicesExhaustive(
        client, studentId, 'schoolId = :schoolId AND agreementChainId = :chainId', { ':schoolId': schoolId, ':chainId': chainId }, undefined, context,
      )).filter((inv) => inv.agreementChainId === chainId && (inv as { isActive?: boolean }).isActive !== false && inv.status !== 'cancelled'));
    }
    const billed = invoices.filter((inv) => billedByChain(inv, chainId));

    if (dto.mode === 'mistake' && invoices.length > 0) {
      throw new ConflictException({
        code: FinanceErrors.AGREEMENT_MISTAKE_AFTER_BILLING,
        message: 'This agreement has priced invoices, so it cannot be ended as a mistake. End it on a date instead.',
        invoiceCount: invoices.length,
      });
    }

    const open = billed
      .map((inv) => ({ inv, figures: agreementInvoiceFigures(inv) }))
      .filter(({ inv, figures }) => figures.outstanding > 0 && (!scheduled || isInvoiceOverdue(inv, today)))
      .map(({ inv, figures }) => ({
        invoiceId: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        studentId: inv.studentId,
        dueDate: inv.dueDate,
        amountDue: round2(inv.amountDue ?? 0),
        agreementShare: figures.outstanding,
      }));
    if (open.length > 0) {
      throw new ConflictException({
        code: FinanceErrors.AGREEMENT_HAS_OPEN_BALANCE,
        message: `${open.length} invoice(s) this agreement priced still owe money. Collect or write them off, then end the agreement.`,
        openInvoices: open,
        openAmount: round2(open.reduce((n, o) => n + o.agreementShare, 0)),
      });
    }

    const collected = billed.reduce((n, inv) => n + agreementInvoiceFigures(inv).paid, 0);
    const agreed = [...studentAmounts(existing.terms).values()].reduce((n, v) => n + v, 0);
    const termDays = daysBetween(existing.effectiveFrom, existing.effectiveTo) + 1;
    const elapsedDays = Math.min(termDays, Math.max(0, daysBetween(existing.effectiveFrom, endsOn) + 1));
    const paidAheadAmount = round2(Math.max(0, collected - (agreed * elapsedDays) / termDays));
    if (paidAheadAmount > 0 && !dto.paidAhead) {
      throw new ConflictException({
        code: FinanceErrors.PAID_AHEAD_DECISION_REQUIRED,
        message: `${paidAheadAmount} was paid for the time after ${endsOn}. Choose to refund it or keep it.`,
        paidAhead: { amount: paidAheadAmount },
        endsOn,
      });
    }
    const paidAhead = { amount: paidAheadAmount, ...(paidAheadAmount > 0 && dto.paidAhead ? { action: dto.paidAhead.action } : {}) };
    const refundPlan = paidAheadAmount > 0 && dto.paidAhead?.action === 'refund'
      ? await this.paidAheadRefundPlan(client, schoolId, billed, paidAheadAmount, context).catch((err) => {
        this.logger.warn(`Refund plan for agreement ${agreementId} could not be built: ${(err as Error).message}`);
        return undefined;
      })
      : undefined;
    const note = `${dto.reason} [ended ${dto.mode} on ${endsOn}${paidAheadAmount > 0 ? `; paid ahead ${paidAheadAmount}: ${dto.paidAhead!.action}` : ''}]`;

    if (!scheduled) {
      const agreement = await this.cancel(schoolId, agreementId, { version: dto.version, reason: note }, context);
      return { agreement, endsOn, scheduled: false, paidAhead, ...(refundPlan ? { refundPlan } : {}) };
    }

    const now = new Date().toISOString();
    const shortened: BillingAgreementEntity = {
      ...existing,
      effectiveTo: endsOn,
      version: existing.version + 1,
      updatedAt: now,
      updatedBy: context.userId,
    };
    const tableName = this.dynamoDBClient.getTableName();
    const items: any[] = [{
      Put: {
        TableName: tableName,
        Item: shortened as any,
        ConditionExpression: 'version = :expectedVersion AND #st = :active',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':expectedVersion': existing.version, ':active': 'active' },
      },
    }];
    const descriptors: TransactItemDescriptor[] = [{ kind: 'agreement' }];
    for (const studentId of existing.studentIds) {
      items.push(this.buildPointerPut(tableName, schoolId, studentId, shortened, context));
      descriptors.push({ kind: 'pointer-put', studentId });
      items.push({
        Update: {
          TableName: tableName,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.agreementActiveLock(schoolId, studentId) },
          UpdateExpression: 'SET effectiveTo = :effectiveTo, #ttl = :ttl',
          ConditionExpression: 'agreementId = :id',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: {
            ':id': existing.agreementId,
            ':effectiveTo': endsOn,
            ':ttl': createAgreementActiveLockEntity(context.tenantId, schoolId, studentId, { agreementId, effectiveTo: endsOn }, context.userId).ttl,
          },
        },
      });
      descriptors.push({ kind: 'lock-update', studentId });
    }
    items.push({
      Put: {
        TableName: tableName,
        Item: agreementAuditFor(context.tenantId, shortened, 'updated', this.actor(context), { reason: note, occurredAt: now }) as any,
      },
    });
    descriptors.push({ kind: 'audit' });
    await this.executeTransact(client, items, descriptors);
    this.auditLogger.log(
      AuditAction.AGREEMENT_CANCELLED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'AGREEMENT', id: agreementId, name: existing.title },
      { schoolId, scheduledEnd: endsOn, reason: dto.reason },
    );
    return { agreement: billingAgreementEntityToDto(shortened, await this.schoolToday(context)), endsOn, scheduled: true, paidAhead, ...(refundPlan ? { refundPlan } : {}) };
  }

  /**
   * The refund requests an accountant files for a paid-ahead amount (#1493):
   * newest payment first, one line per payment and invoice, never more than a
   * payment still holds. A plan only: no request is created and no money moves
   * until the refund flow (request, approve, process, complete) is run on it.
   */
  private async paidAheadRefundPlan(
    client: unknown,
    schoolId: string,
    billed: InvoiceEntity[],
    paidAhead: number,
    context: RequestContext,
  ): Promise<PaidAheadRefundPlan> {
    const lines: PaidAheadRefundPlan['lines'] = [];
    let remaining = paidAhead;
    const candidates: Array<{ payment: PaymentEntity; invoiceId: string; applied: number }> = [];
    for (const inv of billed) {
      for (const payment of await this.paymentsForInvoice(client, schoolId, inv.invoiceId, context)) {
        if (payment.status !== 'completed' && payment.status !== 'partially_refunded') continue;
        if (refundWouldStrandMoney(payment)) continue;
        const applied = payment.invoiceId === inv.invoiceId
          ? payment.amount
          : (payment.applications ?? []).filter((a) => a.targetType === 'invoice' && a.invoiceId === inv.invoiceId).reduce((n, a) => n + a.amount, 0);
        if (applied > 0) candidates.push({ payment, invoiceId: inv.invoiceId, applied });
      }
    }
    candidates.sort((a, b) => String(b.payment.paidAt ?? '').localeCompare(String(a.payment.paidAt ?? '')));
    const used = new Map<string, number>();
    for (const { payment, invoiceId, applied } of candidates) {
      if (remaining <= 0) break;
      const refunded = (payment.refunds ?? []).reduce((n, r) => (r.status === 'completed' ? n + r.amount : n), 0);
      const held = round2(payment.amount - refunded - (used.get(payment.paymentId) ?? 0));
      const amount = round2(Math.min(remaining, held, applied));
      if (amount <= 0) continue;
      lines.push({ paymentId: payment.paymentId, invoiceId, amount });
      used.set(payment.paymentId, round2((used.get(payment.paymentId) ?? 0) + amount));
      remaining = round2(remaining - amount);
    }
    return { lines, shortfall: round2(Math.max(0, remaining)) };
  }

  private async paymentsForInvoice(client: unknown, schoolId: string, invoiceId: string, context: RequestContext): Promise<PaymentEntity[]> {
    const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
      client as any,
      'GSI1',
      GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      'PAYMENT',
      'begins_with',
      'invoiceId = :invoiceId OR contains(applicationInvoiceIds, :invoiceId)',
      { ':invoiceId': invoiceId },
    );
    return result.items;
  }

  // ==========================================================================
  // FB-3.5 — activation with per-student locks + open-invoice conflict check
  // ==========================================================================

  async activate(
    schoolId: string,
    agreementId: string,
    dto: ActivateAgreementDtoZ,
    context: RequestContext,
  ): Promise<BillingAgreement> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.loadAgreement(client, context.tenantId, schoolId, agreementId);
    if (!existing) {
      throw new NotFoundException({
        code: FinanceErrors.AGREEMENT_NOT_FOUND,
        message: `Agreement ${agreementId} not found`,
      });
    }

    this.assertVersionMatch(existing, dto.version);
    assertAgreementTransition(existing.status, 'active');
    await assertConcessionApprover(this.identityClient, schoolId, context, 'agreement_activate');

    // Round-3 C1 — re-assert the cross-field invariants on the STORED
    // draft before any lock work: a draft persisted before an invariant
    // was added (or written by an older build) must not activate
    // incomplete — activation is the gate where wrong terms start
    // pricing invoices.
    assertAgreementInvariants(existing);

    // FIN-AG.1 — the STORED dates, so a draft saved with BS-typed dates
    // cannot start holding locks.
    const today = await this.schoolToday(context);
    const dateWarnings = assertAgreementDates(existing, today, dto.acknowledgeDateWarning);
    await this.assertCoversNoTaxedFee(schoolId, existing.coveredFeeTypes, context);

    await this.validateEnrollment(existing.studentIds, schoolId, context);

    const conflicts = await this.findConflictingOpenInvoices(client, schoolId, existing, context);
    if (conflicts.length > 0 && !dto.acknowledgeOpenInvoices) {
      // Warning-with-listing (epic §3.2): the operator resolves via cancel /
      // credit note, or re-submits with acknowledgeOpenInvoices: true.
      throw new ConflictException({
        code: FinanceErrors.CONFLICTING_OPEN_INVOICES,
        message:
          `${conflicts.length} open standard invoice(s) cover fee types this agreement replaces. ` +
          'Resolve them or re-submit with acknowledgeOpenInvoices: true.',
        conflicts,
      });
    }

    // Review F7 — stale-lock reclaim (consecutive-term scenario): the
    // previous term's agreement expired naturally (effectiveTo < today),
    // so nothing deleted its per-student locks, and the 30-day TTL grace
    // means they can still exist — blocking the NEXT term's activation
    // with a spurious AGREEMENT_OVERLAP. Delete provably-expired locks in
    // a conditional pre-step; the conditional Puts in the transact below
    // stay unchanged. (A transactWrite cannot Delete and Put the same key,
    // hence the separate pre-step; the `effectiveTo < :today` condition
    // guards against racing a live lock.)
    await this.reclaimExpiredLocks(client, schoolId, existing.studentIds, today, context);

    const now = new Date().toISOString();
    const activated: BillingAgreementEntity = {
      ...existing,
      status: 'active',
      version: existing.version + 1,
      approvedBy: context.userId,
      approvedAt: now,
      termsVersion: agreementTermsVersionOf(existing),
      statusHistory: [
        ...(existing.statusHistory ?? []),
        { from: 'draft', to: 'active', changedAt: now, changedBy: context.userId },
      ],
      gsi1sk: agreementGsi1sk('active', existing.effectiveFrom),
      updatedAt: now,
      updatedBy: context.userId,
    };

    const tableName = this.dynamoDBClient.getTableName();
    const items: any[] = [];
    const descriptors: TransactItemDescriptor[] = [];

    items.push({
      Put: {
        TableName: tableName,
        Item: activated as any,
        ConditionExpression: 'version = :expectedVersion AND #st = :draft',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':expectedVersion': existing.version,
          ':draft': 'draft',
        },
      },
    });
    descriptors.push({ kind: 'agreement' });

    for (const studentId of existing.studentIds) {
      items.push(this.buildPointerPut(tableName, schoolId, studentId, activated, context));
      descriptors.push({ kind: 'pointer-put', studentId });
    }

    for (const studentId of existing.studentIds) {
      const lock = createAgreementActiveLockEntity(
        context.tenantId,
        schoolId,
        studentId,
        { agreementId, effectiveTo: existing.effectiveTo },
        context.userId,
      );
      items.push({
        Put: {
          TableName: tableName,
          Item: lock as any,
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
      descriptors.push({ kind: 'lock-put', studentId });
    }

    items.push({
      Put: {
        TableName: tableName,
        Item: agreementAuditFor(context.tenantId, activated, 'activated', this.actor(context), { occurredAt: now }) as any,
      },
    });
    descriptors.push({ kind: 'audit' });

    await this.executeTransact(client, items, descriptors);

    this.eventsService
      .publishAgreementActivated(context.tenantId, schoolId, agreementId, existing.studentIds)
      .catch((err) => this.logger.error(`Failed to publish AgreementActivated: ${err.message}`));

    this.auditLogger.log(
      AuditAction.AGREEMENT_ACTIVATED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'AGREEMENT', id: agreementId, name: existing.title },
      {
        schoolId,
        studentCount: existing.studentIds.length,
        effectiveFrom: existing.effectiveFrom,
        effectiveTo: existing.effectiveTo,
        // Operator saw the warning and proceeded — record what they acknowledged.
        ...(conflicts.length > 0 && { acknowledgedOpenInvoices: conflicts }),
        ...(dateWarnings.length > 0 && { acknowledgedDateWarnings: dateWarnings }),
      },
    );

    return billingAgreementEntityToDto(activated, await this.schoolToday(context));
  }

  // ==========================================================================
  // FB-3.6 — version history
  // ==========================================================================

  async getVersionHistory(
    schoolId: string,
    agreementId: string,
    context: RequestContext,
  ): Promise<BillingAgreement[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.loadAgreement(client, context.tenantId, schoolId, agreementId);
    if (!entity) {
      throw new NotFoundException({
        code: FinanceErrors.AGREEMENT_NOT_FOUND,
        message: `Agreement ${agreementId} not found`,
      });
    }

    const parentId = entity.versionParentId || entity.agreementId;

    const result = await this.dynamoDBClient.query<BillingAgreementEntity>(
      client,
      context.tenantId,
      `AGREEMENT#${schoolId}#`,
      'entityType = :et AND (versionParentId = :parentId OR agreementId = :parentId)',
      { ':et': 'AGREEMENT', ':parentId': parentId },
    );

    return result.items
      .sort((a, b) => a.version - b.version)
      .map((item) => billingAgreementEntityToDto(item));
  }

  // ==========================================================================
  // FIN-AG.15 — detail · FIN-AG.10 — student summary
  // ==========================================================================

  /**
   * The agreement plus its students resolved through the school roster (a
   * student the roster no longer lists falls back to their billing-account
   * name; neither → `resolved: false`, no name), the invoices any version of
   * its chain priced, and the chain's lifecycle audit.
   */
  async getDetail(
    schoolId: string,
    agreementId: string,
    context: RequestContext,
  ): Promise<BillingAgreementDetail> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entity = await this.loadAgreement(client, context.tenantId, schoolId, agreementId);
    if (!entity) {
      throw new NotFoundException({
        code: FinanceErrors.AGREEMENT_NOT_FOUND,
        message: `Agreement ${agreementId} not found`,
      });
    }
    const chainId = agreementChainIdOf(entity);

    const rosterRead = this.identityClient.getStudentDirectoryBySchool(schoolId, context);
    const [chain, auditTrail, roster, known, actorNames] = await Promise.all([
      this.loadChain(client, schoolId, chainId, context),
      this.loadAuditTrail(client, schoolId, chainId, context),
      rosterRead,
      searchableStudents(() => rosterRead, this.dynamoDBClient, client, context.tenantId, schoolId),
      this.actorNamesFor(entity, context),
    ]);

    const chainStudentIds = [...new Set([entity, ...chain].flatMap((a) => a.studentIds ?? []))];
    const today = await this.schoolToday(context);
    const relatedInvoices: AgreementRelatedInvoice[] = [];
    const billedByStudent = new Map<string, InvoiceEntity[]>();
    for (const studentId of chainStudentIds) {
      const invoices = await this.queryStudentInvoicesExhaustive(
        client,
        studentId,
        'schoolId = :schoolId AND agreementChainId = :chainId',
        { ':schoolId': schoolId, ':chainId': chainId },
        undefined,
        context,
      );
      billedByStudent.set(studentId, invoices.filter((invoice) => billedByChain(invoice, chainId)));
      for (const invoice of invoices) {
        if ((invoice as { isActive?: boolean }).isActive === false) continue;
        relatedInvoices.push({
          invoiceId: invoice.invoiceId,
          invoiceNumber: invoice.invoiceNumber,
          studentId: invoice.studentId,
          status: invoice.status as AgreementRelatedInvoice['status'],
          isOverdue: isInvoiceOverdue(invoice, today),
          amount: invoice.grandTotal,
          issuedDate: invoice.issuedDate,
          ...(invoice.dueDate && { dueDate: invoice.dueDate }),
          ...(typeof invoice.amountDue === 'number' && { amountDue: invoice.amountDue }),
          ...(invoice.lineItems && { agreementShare: round2(agreementInvoiceFigures(invoice).share) }),
          ...(invoice.agreementId && { agreementId: invoice.agreementId }),
          ...(invoice.agreementTermsVersion !== undefined && { agreementTermsVersion: invoice.agreementTermsVersion }),
        });
      }
    }
    relatedInvoices.sort((a, b) => b.issuedDate.localeCompare(a.issuedDate) || a.invoiceNumber.localeCompare(b.invoiceNumber));

    const shares = studentAmounts(entity.terms);
    const students: AgreementDetailStudent[] = entity.studentIds.map((studentId) => {
      const onRoster = roster.get(studentId);
      const named = onRoster ?? known.get(studentId);
      const progress = studentProgress(shares.get(studentId) ?? 0, billedByStudent.get(studentId) ?? []);
      if (!named?.fullName) return { studentId, resolved: false, atSchool: !!onRoster, progress };
      return {
        studentId,
        resolved: true,
        atSchool: !!onRoster,
        name: named.fullName,
        ...(named.studentNumber && { studentNumber: named.studentNumber }),
        ...(onRoster?.gradeLevel && { gradeLevel: onRoster.gradeLevel }),
        progress,
      };
    });

    const standard = await this.standardResolver(schoolId, context)(entity);
    return {
      ...billingAgreementEntityToDto(entity, today),
      agreementChainId: chainId,
      students,
      relatedInvoices,
      auditTrail,
      actorNames,
      ...(standard ? { standard } : {}),
    };
  }

  /**
   * #1488 — a function that prices an agreement's term at the standard fees.
   * Years, fee catalogs, roster, enrollment types and a child's invoices are
   * read once per resolver. Resolves undefined when any read fails, so a
   * list or detail read never fails on it.
   */
  private standardResolver(schoolId: string, context: RequestContext) {
    const memo = new Map<string, Promise<any>>();
    const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
      if (!memo.has(key)) memo.set(key, load());
      return memo.get(key)!;
    };
    return async (
      input: { studentIds: readonly string[]; coveredFeeTypes: readonly string[]; effectiveFrom: string; effectiveTo: string; terms?: BillingAgreementEntity['terms'] },
    ): Promise<AgreementStandard | undefined> => {
      try {
        const [years, directory, calendarSystem] = await Promise.all([
          once('years', () => this.identityClient.getAcademicYears(schoolId, context)),
          once('directory', () => this.identityClient.getStudentDirectoryBySchool(schoolId, context)),
          once<CalendarSystem>('calendar', async () => (await this.tenantSettings?.getCalendarSystem(context).catch(() => 'gregorian' as const)) ?? 'gregorian'),
        ]);
        const overlapping = (years ?? []).filter((y) => y.startDate && y.endDate
          && y.startDate.slice(0, 10) <= input.effectiveTo && y.endDate.slice(0, 10) >= input.effectiveFrom);
        if (overlapping.length === 0) return undefined;
        const fees = (await Promise.all(overlapping.map((y) =>
          once(`fees:${y.name}`, () => this.feeStructuresService.listActiveForYear(schoolId, y.name, context))))).flat();
        const families = await once(`families:${overlapping.map((y) => y.name).join('|')}`, () =>
          this.feeStructuresService.getFeeFamilies(schoolId, fees, context));
        const restricts = fees.some((f) => input.coveredFeeTypes.includes(f.feeType) && feeRestrictsEnrollmentType(f));
        const enrollment = restricts
          ? await once(`enrollment:${overlapping[0].yearId}`, () => this.identityClient.getEnrollmentTypesForYear(schoolId, overlapping[0].yearId, context))
          : undefined;
        const students = new Map(input.studentIds.map((id) => [id, {
          gradeLevel: directory.get(id)?.gradeLevel,
          enrollmentType: enrollment ? toFeeEnrollmentType(enrollment.get(id)) : null,
        }]));
        const needsBilled = fees.some((f) => input.coveredFeeTypes.includes(f.feeType) && (f.frequency === 'one_time' || f.frequency === 'annual'));
        const billedFeeIds = new Map<string, ReadonlySet<string>>();
        if (needsBilled) {
          const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
          const yearName = overlapping[0].name;
          await Promise.all(input.studentIds.map(async (studentId) => {
            const invoices = await once(`billed:${studentId}:${yearName}`, () => this.queryStudentInvoicesExhaustive(
              client, studentId, 'schoolId = :schoolId AND academicYear = :year', { ':schoolId': schoolId, ':year': yearName }, undefined, context));
            billedFeeIds.set(studentId, new Set(invoices
              .filter((inv) => inv.status !== 'cancelled' && inv.status !== 'draft')
              .flatMap((inv) => (inv.lineItems ?? []).map((li) => li.feeStructureId))));
          }));
        }
        const termly = fees.some((f) => input.coveredFeeTypes.includes(f.feeType) && f.frequency === 'term');
        const schoolTerms = termly
          ? (await Promise.all(overlapping.map((y) => once(`terms:${y.yearId}`, async () => {
              const terms = await this.identityClient.getTermsForYear(schoolId, y.yearId, context);
              if (!terms) throw new Error('the school\'s terms could not be read');
              return terms;
            })))).flat()
          : undefined;
        const billed = this.tenantSettings
          ? await once('billedMonths', () => readBilledMonths(this.dynamoDBClient, this.tenantSettings!, schoolId, context))
          : undefined;
        return computeStandard({ ...input, fees, families, students, billedFeeIds, calendarSystem, schoolTerms, billedMonths: billed?.months });
      } catch (err) {
        this.logger.warn(`standard fees unavailable for the agreement view: ${(err as Error)?.message}`);
        return undefined;
      }
    };
  }

  /** #1488 — the preview of `POST agreements?preview=true`; writes nothing. */
  async previewStandard(schoolId: string, dto: PreviewAgreementStandardDto, context: RequestContext): Promise<AgreementStandard> {
    if (dto.effectiveTo < dto.effectiveFrom) {
      throw new BadRequestException({ code: FinanceErrors.INVALID_DATE_RANGE, message: 'effectiveTo is before effectiveFrom' });
    }
    const standard = await this.standardResolver(schoolId, context)({ ...dto, terms: dto.terms as BillingAgreementEntity['terms'] | undefined });
    if (!standard) {
      throw new ServiceUnavailableException({
        code: FinanceErrors.STANDARD_FEES_UNAVAILABLE,
        message: 'The standard fees for this term could not be worked out (no academic year covers it, or a read failed); try again',
      });
    }
    return standard;
  }

  /** What a chain billed, collected and is owed, by school month of issue, and what is overdue. */
  private async chainMoney(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    entity: BillingAgreementEntity,
    today: string,
    calendarSystem: CalendarSystem,
    context: RequestContext,
  ): Promise<Pick<SummaryRow, 'billed' | 'collected' | 'outstanding' | 'arrears' | 'lateInvoices' | 'byMonth'>> {
    const chainId = agreementChainIdOf(entity);
    const byMonth = new Map<string, { billed: number; collected: number }>();
    let billed = 0;
    let collected = 0;
    let outstanding = 0;
    let arrears = 0;
    let lateInvoices = 0;
    for (const studentId of entity.studentIds) {
      const invoices = await this.queryStudentInvoicesExhaustive(
        client, studentId, 'schoolId = :schoolId AND agreementChainId = :chainId', { ':schoolId': schoolId, ':chainId': chainId }, undefined, context,
      );
      for (const invoice of invoices.filter((inv) => billedByChain(inv, chainId))) {
        const f = agreementInvoiceFigures(invoice);
        billed += f.share;
        collected += f.paid;
        outstanding += f.outstanding;
        if (f.outstanding > 0 && isInvoiceOverdue(invoice, today)) {
          lateInvoices++;
          arrears += f.outstanding;
        }
        const month = calendarMonthOf(invoice.issuedDate, calendarSystem)?.month;
        if (month) {
          const m = byMonth.get(month) ?? { billed: 0, collected: 0 };
          m.billed = round2(m.billed + f.share);
          m.collected = round2(m.collected + f.paid);
          byMonth.set(month, m);
        }
      }
    }
    return { billed: round2(billed), collected: round2(collected), outstanding: round2(outstanding), arrears: round2(arrears), lateInvoices, byMonth };
  }

  /**
   * #1486 / #1509 — the school-wide agreements band: money and counts of the
   * agreements in force, what is behind, the month strip, arrears and what is
   * agreed below standard. Money counts each agreement's share of its invoices.
   */
  async schoolSummary(schoolId: string, context: RequestContext): Promise<AgreementsSummary> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const [entities, today, calendarSystem, directory] = await Promise.all([
      this.queryGsi1All(client, gsi1pk, 'AGREEMENT#'),
      this.schoolToday(context),
      Promise.resolve(this.tenantSettings?.getCalendarSystem(context)).then((c) => c ?? 'gregorian').catch(() => 'gregorian' as const),
      this.identityClient.getStudentDirectoryBySchool(schoolId, context).catch(() => undefined),
    ]);
    const standardOf = this.standardResolver(schoolId, context);
    const rows: SummaryRow[] = [];
    for (const entity of entities) {
      const status = billingAgreementEntityToDto(entity, today).status;
      const inForce = status === 'active' && inForceOn(entity, today);
      const money = inForce
        ? await this.chainMoney(client, schoolId, entity, today, calendarSystem, context)
        : { billed: 0, collected: 0, outstanding: 0, arrears: 0, lateInvoices: 0, byMonth: new Map() };
      const standard = inForce ? await standardOf(entity) : undefined;
      rows.push({
        entity,
        status,
        ...money,
        ...(standard ? { standardOff: standard.off } : {}),
        studentsLeft: directory ? entity.studentIds.filter((id) => directory.get(id)?.status !== 'active').length : 0,
      });
    }
    return { ...summarizeAgreementRows(rows, today), ...(directory ? {} : { partial: true }) };
  }

  /**
   * #1487 — the list with `standing`, `endsBefore`, `gradeLevel`, `studentId`
   * and `sort`: every agreement read with its figures, filtered and sorted in
   * memory, paged by an offset cursor so the order holds across pages.
   */
  async listView(
    schoolId: string,
    context: RequestContext,
    options: {
      status?: AgreementStatus;
      familyId?: string;
      studentId?: string;
      gradeLevel?: string;
      endsBefore?: string;
      standing?: AgreementStanding;
      endingDays?: number;
      sort?: AgreementListSort;
      search?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{ items: BillingAgreementListItem[]; lastEvaluatedKey?: string; hasMore: boolean; summary?: BillingAgreementListCounts }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const [all, today, directory] = await Promise.all([
      this.queryGsi1All(client, gsi1pk, 'AGREEMENT#'),
      this.schoolToday(context),
      this.identityClient.getStudentDirectoryBySchool(schoolId, context).catch(() => new Map() as Awaited<ReturnType<IdentityClientService['getStudentDirectoryBySchool']>>),
    ]);
    const term = searchTerm(options.search);
    const matched = term
      ? new Set(matchStudents(
        await searchableStudents(() => Promise.resolve(directory), this.dynamoDBClient, client, context.tenantId, schoolId), term,
      ).map((m) => m.id))
      : undefined;
    const candidates = all.filter((entity) => {
      const status = billingAgreementEntityToDto(entity, today).status;
      return (!options.status || status === options.status)
        && (!options.familyId || entity.familyId === options.familyId)
        && (!options.studentId || (entity.studentIds ?? []).includes(options.studentId))
        && (!options.endsBefore || entity.effectiveTo < options.endsBefore)
        && (!options.gradeLevel || entity.studentIds.some((id) => directory.get(id)?.gradeLevel === options.gradeLevel))
        && (!matched || (entity.studentIds ?? []).some((id) => matched.has(id)));
    });
    const rows = await this.listRows(client, schoolId, candidates, context);
    const facts = rows.map((row, i): ListRowFacts & { row: BillingAgreementListItem } => ({
      row,
      entity: candidates[i],
      status: billingAgreementEntityToDto(candidates[i], today).status,
      outstanding: row.figures?.outstanding ?? 0,
      lateInvoices: row.figures?.lateInvoiceCount ?? 0,
      billed: row.figures?.billed ?? 0,
      off: row.standard?.off ?? 0,
      grades: new Set(),
    }));
    const kept = facts.filter((f) => matchesAgreementStanding(f, options.standing, today, options.endingDays ?? 30));
    const sorted = sortAgreementRows(kept, options.sort ?? 'newest');
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const offset = Math.max(0, parseInt(Buffer.from(options.cursor ?? '', 'base64url').toString(), 10) || 0);
    const hasMore = offset + limit < sorted.length;
    return {
      items: sorted.slice(offset, offset + limit).map((f) => f.row),
      hasMore,
      ...(hasMore ? { lastEvaluatedKey: Buffer.from(String(offset + limit)).toString('base64url') } : {}),
      ...(options.cursor ? {} : { summary: await this.listCounts(client, gsi1pk, context) }),
    };
  }

  /** Display names for the user ids the agreement row carries; an id identity cannot name is left out. */
  private async actorNamesFor(entity: BillingAgreementEntity, context: RequestContext): Promise<Record<string, string>> {
    const ids = new Set(
      [entity.createdBy, entity.approvedBy, ...(entity.statusHistory ?? []).map((h) => h.changedBy)]
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const named = await Promise.all([...ids].map(async (id) => [id, await this.identityClient.getUserDisplayName(id, context)] as const));
    return Object.fromEntries(named.filter((entry): entry is readonly [string, string] => !!entry[1]));
  }

  /**
   * AG-D7 redacted view for finance staff at `billing:view`: per agreement
   * naming the student, this student's share and what the chain has billed
   * them so far. No payer, notes, family total or other students' terms.
   * Superseded versions are left out (their successor carries the chain).
   */
  async getStudentSummary(
    studentId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<StudentAgreementSummaryResponse> {
    const { items: agreements } = await this.listForStudent(studentId, schoolId, context);
    const shown = agreements.filter((a) => a.status !== 'superseded');
    if (shown.length === 0) return { studentId, schoolId, items: [] };

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const invoices = await this.queryStudentInvoicesExhaustive(
      client,
      studentId,
      'schoolId = :schoolId AND attribute_exists(agreementChainId)',
      { ':schoolId': schoolId },
      undefined,
      context,
    );

    const items: StudentAgreementSummaryItem[] = shown.map((a) => {
      const chainId = a.versionParentId ?? a.id;
      const lines = a.terms.agreementType === 'per_student'
        ? a.terms.lines.filter((l) => l.studentId === studentId).map((l) => ({
          ...(l.feeType && { feeType: l.feeType }),
          amount: l.amount,
        }))
        : undefined;
      const allocationAmount = a.terms.agreementType === 'fixed_total'
        ? a.terms.allocation.find((e) => e.studentId === studentId)?.amount ?? 0
        : (lines ?? []).reduce((sum, l) => sum + l.amount, 0);

      const progress = studentProgress(allocationAmount, invoices.filter((inv) => billedByChain(inv, chainId)));

      return {
        agreementId: a.id,
        agreementChainId: chainId,
        title: a.title,
        status: a.status,
        agreementType: a.agreementType,
        termsVersion: a.termsVersion ?? 1,
        effectiveFrom: a.effectiveFrom,
        effectiveTo: a.effectiveTo,
        coveredFeeTypes: a.coveredFeeTypes,
        currency: a.currency,
        allocation: progress.allocation,
        ...(lines && { lines }),
        billed: progress.billed,
        paid: progress.paid,
        outstanding: progress.outstanding,
        notYetBilled: progress.notYetBilled,
        invoiceCount: progress.invoiceCount,
      };
    });

    return { studentId, schoolId, items };
  }

  // ==========================================================================
  // Private helpers
  // ==========================================================================

  private async loadChain(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    chainId: string,
    context: RequestContext,
  ): Promise<BillingAgreementEntity[]> {
    const rows: BillingAgreementEntity[] = [];
    let startKey: Record<string, any> | undefined;
    for (let page = 0; page < GSI1_COUNT_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.query<BillingAgreementEntity>(
        client,
        context.tenantId,
        `AGREEMENT#${schoolId}#`,
        'entityType = :et AND (versionParentId = :parentId OR agreementId = :parentId)',
        { ':et': 'AGREEMENT', ':parentId': chainId },
        undefined,
        undefined,
        startKey,
      );
      rows.push(...result.items);
      if (!result.lastEvaluatedKey) break;
      startKey = decodeCursor(result.lastEvaluatedKey);
    }
    return rows;
  }

  private async loadAuditTrail(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    chainId: string,
    context: RequestContext,
  ): Promise<AgreementAuditEntry[]> {
    const rows: AgreementAuditEntity[] = [];
    let startKey: Record<string, any> | undefined;
    for (let page = 0; page < GSI1_COUNT_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.query<AgreementAuditEntity>(
        client,
        context.tenantId,
        EntityKeyBuilder.agreementAuditPrefix(schoolId, chainId),
        undefined,
        undefined,
        undefined,
        undefined,
        startKey,
      );
      rows.push(...result.items);
      if (!result.lastEvaluatedKey) break;
      startKey = decodeCursor(result.lastEvaluatedKey);
    }
    const names = new Map<string, string | null>();
    await Promise.all([...new Set(rows.map((r) => r.actorId))].map(async (id) => {
      names.set(id, await this.identityClient.getUserDisplayName(id, context));
    }));
    return rows.map((r) => ({
      id: r.auditId,
      action: r.action,
      agreementId: r.agreementId,
      agreementChainId: r.agreementChainId,
      // Never the bare user id: the FE shows `actor` as sent.
      actor: names.get(r.actorId) || r.actorEmail || 'Unknown user',
      actorId: r.actorId,
      ...(r.actorRole && { actorRole: r.actorRole }),
      at: r.occurredAt,
      ...(r.reason && { reason: r.reason }),
      termsHash: r.termsHash,
      ...(r.termsVersion !== undefined && { termsVersion: r.termsVersion }),
      ...(r.studentId && { studentId: r.studentId }),
      ...(r.invoiceId && { invoiceId: r.invoiceId }),
    }));
  }

  /**
   * FIN-AG.14 — `studentsCovered`: unique students on stored-active
   * agreements in effect today (cancelled and superseded rows sit under
   * other gsi1sk prefixes). `activeCount` matches `status=active` (not lapsed).
   */
  private async listCounts(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    gsi1pk: string,
    context: RequestContext,
  ): Promise<BillingAgreementListCounts> {
    const today = await this.schoolToday(context);
    const [active, drafts] = await Promise.all([
      this.queryGsi1All(client, gsi1pk, 'AGREEMENT#active#'),
      this.queryGsi1All(client, gsi1pk, 'AGREEMENT#draft#'),
    ]);
    const presentedActive = active.filter((a) => a.effectiveTo >= today);
    const covered = new Set(
      presentedActive.filter((a) => inForceOn(a, today)).flatMap((a) => a.studentIds ?? []),
    );
    return {
      studentsCovered: covered.size,
      activeCount: presentedActive.length,
      draftCount: drafts.length,
      asOf: today,
    };
  }

  private async queryGsi1All(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    gsi1pk: string,
    skPrefix: string,
  ): Promise<BillingAgreementEntity[]> {
    const rows: BillingAgreementEntity[] = [];
    let startKey: Record<string, any> | undefined;
    for (let page = 0; page < GSI1_COUNT_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<BillingAgreementEntity>(
        client,
        'GSI1',
        gsi1pk,
        skPrefix,
        'begins_with',
        'isActive <> :false',
        { ':false': false },
        undefined,
        GSI1_COUNT_PAGE_SIZE,
        true,
        startKey,
      );
      rows.push(...result.items);
      if (!result.lastEvaluatedKey) break;
      startKey = decodeCursor(result.lastEvaluatedKey);
    }
    return rows;
  }

  private actor(context: RequestContext): { userId: string; email?: string; role?: string; noSecondPerson?: boolean } {
    return {
      userId: context.userId,
      ...(context.email ? { email: context.email } : {}),
      ...(context.role ? { role: context.role } : {}),
      ...(context.noSecondPerson ? { noSecondPerson: true } : {}),
    };
  }

  /** The school's calendar day (tenant timezone; UTC when unknown). */
  private async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }

  private async loadAgreement(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    schoolId: string,
    agreementId: string,
  ): Promise<BillingAgreementEntity | null> {
    const entity = await this.dynamoDBClient.getItem<BillingAgreementEntity>(
      client,
      tenantId,
      EntityKeyBuilder.agreement(schoolId, agreementId),
    );
    // SK embeds schoolId, so a wrong-school id misses naturally; the
    // isActive filter hides soft-deleted rows (P1d server-side filtering).
    if (!entity || entity.isActive === false) return null;
    return entity;
  }

  private assertVersionMatch(existing: BillingAgreementEntity, bodyVersion: number): void {
    if (bodyVersion !== existing.version) {
      throw new ConflictException({
        code: FinanceErrors.CONCURRENT_UPDATE,
        message: `Agreement version mismatch: expected ${existing.version}, received ${bodyVersion}. Refetch and retry.`,
      });
    }
  }

  /**
   * Review F7 — delete naturally-expired activation locks (effectiveTo
   * strictly before today) for the given students so a consecutive-term
   * activation isn't blocked by the previous term's not-yet-TTL-cleared
   * lock. The DeleteItem is conditional on `effectiveTo < :today`, so a
   * lock that became live between the read and the delete survives and
   * the activation transact still 409s on it (fail-safe).
   */
  private async reclaimExpiredLocks(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    studentIds: string[],
    today: string,
    context: RequestContext,
  ): Promise<void> {
    for (const studentId of studentIds) {
      const lockKey = EntityKeyBuilder.agreementActiveLock(schoolId, studentId);
      const lock = await this.dynamoDBClient.getItem<AgreementActiveLockEntity>(
        client,
        context.tenantId,
        lockKey,
      );
      if (!lock || !(lock.effectiveTo < today)) continue;

      try {
        await this.dynamoDBClient.deleteItem(
          client,
          context.tenantId,
          lockKey,
          'effectiveTo < :today',
          { ':today': today },
        );
        this.logger.log(
          `Reclaimed expired agreement lock: schoolId=${schoolId} studentId=${studentId} ` +
            `holder=${lock.agreementId} effectiveTo=${lock.effectiveTo}`,
        );
      } catch (err: any) {
        // Lock turned live (or vanished) concurrently — leave it to the
        // activation transact, which 409s AGREEMENT_OVERLAP if it's held.
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
  }

  private mergeEntity(
    existing: BillingAgreementEntity,
    dto: UpdateBillingAgreementDto,
    context: RequestContext,
  ): BillingAgreementEntity {
    const now = new Date().toISOString();
    const merged: BillingAgreementEntity = {
      ...existing,
      ...(dto.title !== undefined && { title: dto.title }),
      ...(dto.payer !== undefined && { payer: dto.payer }),
      ...(dto.studentIds !== undefined && { studentIds: dto.studentIds }),
      ...(dto.agreementType !== undefined && { agreementType: dto.agreementType }),
      ...(dto.terms !== undefined && { terms: dto.terms }),
      ...(dto.coveredFeeTypes !== undefined && { coveredFeeTypes: dto.coveredFeeTypes }),
      ...(dto.billingFrequency !== undefined && { billingFrequency: dto.billingFrequency }),
      ...(dto.currency !== undefined && { currency: dto.currency }),
      ...(dto.effectiveFrom !== undefined && { effectiveFrom: dto.effectiveFrom }),
      ...(dto.effectiveTo !== undefined && { effectiveTo: dto.effectiveTo }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
      version: existing.version + 1,
      updatedAt: now,
      updatedBy: context.userId,
    };
    if (dto.familyId !== undefined) {
      merged.familyId = dto.familyId === null ? undefined : dto.familyId;
    }
    merged.gsi1sk = agreementGsi1sk(merged.status, merged.effectiveFrom);
    return merged;
  }

  private buildPointerPut(
    tableName: string,
    schoolId: string,
    studentId: string,
    agreement: BillingAgreementEntity,
    context: RequestContext,
  ): { Put: { TableName: string; Item: any } } {
    return {
      Put: {
        TableName: tableName,
        Item: createAgreementMemberEntity(
          context.tenantId,
          schoolId,
          studentId,
          {
            agreementId: agreement.agreementId,
            status: agreement.status,
            effectiveFrom: agreement.effectiveFrom,
            effectiveTo: agreement.effectiveTo,
          },
          context.userId,
        ) as any,
      },
    };
  }

  /**
   * Runs the transact and maps TransactionCanceledException using the
   * descriptor list (same order as TransactItems — DDB returns
   * CancellationReasons positionally):
   *   - failed lock-put(s) → 409 AGREEMENT_OVERLAP with the studentId(s),
   *     plus a best-effort holder lookup for the conflicting agreementId
   *   - any other ConditionalCheckFailed → 409 CONCURRENT_UPDATE
   */
  private async executeTransact(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    items: any[],
    descriptors: TransactItemDescriptor[],
  ): Promise<void> {
    try {
      await this.dynamoDBClient.transactWrite(client, items);
    } catch (error: any) {
      if (error?.name !== 'TransactionCanceledException') throw error;
      const reasons: Array<{ Code?: string }> = error.CancellationReasons ?? [];

      const failedLockStudents = descriptors
        .map((d, i) => ({ d, code: reasons[i]?.Code }))
        .filter(({ d, code }) => d.kind === 'lock-put' && code === 'ConditionalCheckFailed')
        .map(({ d }) => d.studentId as string);

      if (failedLockStudents.length > 0) {
        // Another agreement holds the activation lock for these students —
        // the binding overlap enforcement (FB-3.5). Best-effort holder
        // lookup for the 409 payload; the OUTCOME does not depend on it.
        let conflictingAgreementId: string | undefined;
        try {
          const lockItem = items.find(
            (_, i) =>
              descriptors[i].kind === 'lock-put' &&
              descriptors[i].studentId === failedLockStudents[0],
          );
          const lockKey = lockItem?.Put?.Item?.entityKey as string | undefined;
          const tenantId = lockItem?.Put?.Item?.tenantId as string | undefined;
          if (lockKey && tenantId) {
            const holder = await this.dynamoDBClient.getItem<AgreementActiveLockEntity>(
              client,
              tenantId,
              lockKey,
            );
            conflictingAgreementId = holder?.agreementId;
          }
        } catch (lookupErr: any) {
          this.logger.warn(
            `Lock-holder lookup failed during AGREEMENT_OVERLAP classification: ${lookupErr?.message}`,
          );
        }
        throw new ConflictException({
          code: FinanceErrors.AGREEMENT_OVERLAP,
          message: `Another agreement is already active for student(s): ${failedLockStudents.join(', ')}.`,
          studentIds: failedLockStudents,
          ...(conflictingAgreementId && { conflictingAgreementId }),
        });
      }

      if (reasons.some((r) => r?.Code === 'ConditionalCheckFailed')) {
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: 'Agreement was modified by another request. Refetch and retry.',
        });
      }
      throw error;
    }
  }

  private async validateEnrollment(
    studentIds: string[],
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    const contextWithSchool = { ...context, schoolId };
    const missing: string[] = [];
    for (const studentId of studentIds) {
      const info = await this.identityClient.getStudentInfo(studentId, contextWithSchool);
      if (!isStudentAtSchool(info, schoolId)) missing.push(studentId);
    }
    if (missing.length > 0) {
      throw new BadRequestException({
        code: FinanceErrors.AGREEMENT_STUDENT_NOT_ENROLLED,
        message: `Student(s) not enrolled at school ${schoolId}: ${missing.join(', ')}`,
        studentIds: missing,
      });
    }
  }

  private async validateFamilyMembership(
    familyId: string,
    studentIds: string[],
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    const notInFamily: string[] = [];
    for (const studentId of studentIds) {
      // Fail-closed: an academics transport failure returns null (not
      // `{ family: null }`), and an unverifiable membership claim rejects.
      const view = await this.identityClient.getStudentFamily(studentId, schoolId, context);
      if (view?.family?.id !== familyId) notInFamily.push(studentId);
    }
    if (notInFamily.length > 0) {
      throw new BadRequestException({
        code: FinanceErrors.AGREEMENT_STUDENT_NOT_IN_FAMILY,
        message: `Student(s) not members of family ${familyId}: ${notInFamily.join(', ')}`,
        studentIds: notInFamily,
      });
    }
  }

  /**
   * FB-2.5 — ADVISORY overlap detection at draft-create. Query-then-write
   * is inherently racy (two concurrent creates can both pass), so this is
   * a courtesy 409 for the common sequential case only; the BINDING
   * enforcement is the activation lock (FB-3.5).
   */
  private async assertNoAdvisoryOverlap(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    studentIds: string[],
    effectiveFrom: string,
    effectiveTo: string,
    context: RequestContext,
  ): Promise<void> {
    for (const studentId of studentIds) {
      const pointers = await this.dynamoDBClient.queryGSI<AgreementMemberEntity>(
        client,
        'GSI2',
        GSIKeyBuilder.studentScope(context.tenantId, studentId),
        'AGREEMENT#',
        'begins_with',
        undefined,
        undefined,
        undefined,
        100,
        true,
      );

      // Review F8 — closed/inclusive interval check ([from..to], <=) to
      // match the resolver's closed date bound: an agreement is billable
      // ON its effectiveTo day, so two windows sharing a boundary day
      // both price that day and DO conflict.
      const conflict = pointers.items.find(
        (p) =>
          p.schoolId === schoolId &&
          (p.status === 'draft' || p.status === 'active') &&
          effectiveFrom <= p.effectiveTo &&
          p.effectiveFrom <= effectiveTo,
      );
      if (conflict) {
        throw new ConflictException({
          code: FinanceErrors.AGREEMENT_OVERLAP,
          message: `Student ${studentId} already has a ${conflict.status} agreement (${conflict.agreementId}) overlapping ${effectiveFrom}..${effectiveTo}.`,
          studentId,
          conflictingAgreementId: conflict.agreementId,
        });
      }
    }
  }

  /**
   * Review F2 — read one student's GSI2 INVOICE partition to exhaustion.
   * DynamoDB applies `Limit` BEFORE the FilterExpression (see the finance
   * dynamodb-client.service.ts `query` docstring), so a single limit-100
   * page can return zero matches while conflicting rows sit deeper in the
   * partition. Paginate on lastEvaluatedKey (page size 100, hard cap 25
   * pages); if rows remain past the cap, throw an operational 409 telling
   * staff to review manually — never silently pass.
   */
  private async queryStudentInvoicesExhaustive(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    studentId: string,
    filterExpression: string,
    expressionAttributeValues: Record<string, any>,
    expressionAttributeNames: Record<string, string> | undefined,
    context: RequestContext,
  ): Promise<InvoiceEntity[]> {
    const items: InvoiceEntity[] = [];
    let exclusiveStartKey: Record<string, any> | undefined;

    for (let page = 0; page < GSI2_INVOICE_SCAN_MAX_PAGES; page++) {
      const result = await this.dynamoDBClient.queryGSI<InvoiceEntity>(
        client,
        'GSI2',
        GSIKeyBuilder.studentScope(context.tenantId, studentId),
        'INVOICE',
        'begins_with',
        filterExpression,
        expressionAttributeValues,
        expressionAttributeNames,
        GSI2_INVOICE_SCAN_PAGE_SIZE,
        true,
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
        'automated conflict checking stopped at the safety cap. ' +
        'Review the student\'s open invoices manually before activating.',
      studentId,
    });
  }

  /**
   * FB-3.5(2) — existing-invoice conflict check at activation. Read-only
   * direct GSI2 queries in THIS service (importing invoices.service would
   * create a module cycle). Fee types resolve from the line item when
   * stamped; otherwise via FeeStructuresService.getByIds. Pages are read
   * to exhaustion (review F2).
   */
  private async findConflictingOpenInvoices(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    agreement: BillingAgreementEntity,
    context: RequestContext,
  ): Promise<AgreementInvoiceConflict[]> {
    const covered = new Set<string>(agreement.coveredFeeTypes);
    const conflicts: AgreementInvoiceConflict[] = [];
    const seen = new Set<string>();

    for (const studentId of agreement.studentIds) {
      const invoices = await this.queryStudentInvoicesExhaustive(
        client,
        studentId,
        '#st IN (:draft, :issued, :partiallyPaid, :overdue) AND schoolId = :schoolId',
        {
          ':draft': 'draft',
          ':issued': 'issued',
          ':partiallyPaid': 'partially_paid',
          ':overdue': 'overdue',
          ':schoolId': schoolId,
        },
        { '#st': 'status' },
        context,
      );

      for (const invoice of invoices) {
        if (seen.has(invoice.invoiceId)) continue;
        // In-term only (epic §3.2): the invoice's billing window must touch
        // the agreement term. Missing dates are treated as in-term
        // (conservative — better a spurious warning than a silent miss).
        const inTerm =
          (!invoice.issuedDate || invoice.issuedDate <= agreement.effectiveTo) &&
          (!invoice.dueDate || invoice.dueDate >= agreement.effectiveFrom);
        if (!inTerm) continue;

        const lineFeeTypes = new Set<string>();
        const unresolvedFeeStructureIds: string[] = [];
        for (const line of invoice.lineItems ?? []) {
          if (line.isCustom || line.agreementId) continue;
          if (line.feeType) lineFeeTypes.add(line.feeType);
          else if (line.feeStructureId) unresolvedFeeStructureIds.push(line.feeStructureId);
        }
        if (unresolvedFeeStructureIds.length > 0) {
          const feeStructures = await this.feeStructuresService.getByIds(
            schoolId,
            unresolvedFeeStructureIds,
            context,
          );
          for (const fs of feeStructures) lineFeeTypes.add(fs.feeType);
        }

        const matchedFeeTypes = [...lineFeeTypes].filter((ft) => covered.has(ft));
        if (matchedFeeTypes.length > 0) {
          seen.add(invoice.invoiceId);
          conflicts.push({
            invoiceId: invoice.invoiceId,
            invoiceNumber: invoice.invoiceNumber,
            grandTotal: invoice.grandTotal,
            matchedFeeTypes,
            ...(invoice.status === 'draft' ? { isDraft: true } : {}),
          });
        }
      }
    }

    return conflicts;
  }

  /**
   * FB-3.6 — financial-term change on an ACTIVE agreement creates a NEW
   * agreement row (version+1, versionParentId = chain root — fee-structures
   * semantics exactly) and supersedes the old one, atomically re-targeting
   * pointer rows (SK embeds agreementId → Delete+Put) and lock rows (keyed
   * by student → UpdateItem, preserving the deterministic lock key).
   *
   * The superseded row keeps its `version` untouched — an in-flight invoice
   * pinning (agreementId, agreementVersion) still resolves to the exact
   * terms it was priced from.
   */
  /**
   * AG-D11 — agreement lines carry no tax, so an agreement may not replace a
   * fee the school taxes: activating it would silently strip the tax. Refused
   * with 400 AGREEMENT_COVERS_TAXED_FEE when any of the school's live fee
   * structures of a covered fee type has a non-zero tax rate.
   */
  private async assertCoversNoTaxedFee(schoolId: string, coveredFeeTypes: string[], context: RequestContext): Promise<void> {
    const taxed: Array<{ feeStructureId: string; feeType: string; taxRate: number }> = [];
    for (const feeType of coveredFeeTypes) {
      let cursor: string | undefined;
      do {
        const page = await this.feeStructuresService.list(schoolId, context, { feeType, isActive: true, limit: 100, cursor });
        for (const fs of page.items) {
          if ((fs.taxRate ?? 0) > 0) taxed.push({ feeStructureId: fs.id, feeType, taxRate: fs.taxRate as number });
        }
        cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
      } while (cursor);
    }
    if (taxed.length === 0) return;
    throw new BadRequestException({
      code: FinanceErrors.AGREEMENT_COVERS_TAXED_FEE,
      message:
        `This agreement covers ${[...new Set(taxed.map((t) => t.feeType))].join(', ')}, which the school's fee structures tax. ` +
        'Agreement lines carry no tax, so it cannot be activated: remove the fee type from the agreement, or set its tax rate to 0.',
      params: { feeTypes: [...new Set(taxed.map((t) => t.feeType))], feeStructureIds: taxed.map((t) => t.feeStructureId) },
    });
  }

  /**
   * A fixed total prices a student's whole term on their first invoice, so
   * once a student has a live agreement invoice on the chain, a new version
   * that covers more fee types or raises that student's amount could never
   * be billed to them (the term lock refuses it). Refused up front instead
   * of leaving terms nobody can bill. Raising an unbilled student is fine.
   */
  private async assertNoWideningAfterBilling(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    existing: BillingAgreementEntity,
    merged: BillingAgreementEntity,
    context: RequestContext,
  ): Promise<void> {
    if (existing.terms.agreementType !== 'fixed_total') return;
    const oldTypes = new Set<string>(existing.coveredFeeTypes);
    const widenedTypes = merged.coveredFeeTypes.some((t) => !oldTypes.has(t));
    const before = studentAmounts(existing.terms);
    const after = studentAmounts(merged.terms);
    const raised = merged.studentIds.filter((id) => (after.get(id) ?? 0) > (before.get(id) ?? 0));
    const affected = widenedTypes ? existing.studentIds : raised.filter((id) => existing.studentIds.includes(id));
    if (affected.length === 0) return;

    const chainId = existing.versionParentId || existing.agreementId;
    for (const studentId of affected) {
      const invoices = await this.queryStudentInvoicesExhaustive(
        client,
        studentId,
        'schoolId = :schoolId AND agreementChainId = :chainId',
        { ':schoolId': schoolId, ':chainId': chainId },
        undefined,
        context,
      );
      const live = invoices.find((inv) =>
        (inv as { isActive?: boolean }).isActive !== false && inv.status !== 'cancelled' && inv.status !== 'written_off');
      if (!live) continue;
      throw new ConflictException({
        code: FinanceErrors.AGREEMENT_REVERSION_AFTER_BILLING,
        message:
          `Invoice ${live.invoiceNumber} already priced this fixed-total agreement for the term, so a new version ` +
          'that covers more fee types or raises a student\'s amount could never be billed. ' +
          `Cancel (or write off) invoice ${live.invoiceNumber} first, then cancel this agreement and create the new one; ` +
          'a new agreement does not price fees an earlier agreement invoice already priced.',
        invoiceId: live.invoiceId,
        invoiceNumber: live.invoiceNumber,
      });
    }
  }

  private async versionActiveAgreement(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    existing: BillingAgreementEntity,
    dto: UpdateBillingAgreementDto,
    changedFields: string[],
    context: RequestContext,
  ): Promise<BillingAgreement> {
    const merged = this.mergeEntity(existing, dto, context);
    assertAgreementInvariants(merged);
    // A new version is a new set of terms: its dates are checked even when
    // the edit leaves them unchanged.
    const today = await this.schoolToday(context);
    const dateWarnings = assertAgreementDates(merged, today, dto.acknowledgeDateWarning);
    const changeFrom = await this.datedChangeStart(client, schoolId, existing, dto, today, context);
    if (existing.predecessorPricesUntil && merged.effectiveFrom <= existing.predecessorPricesUntil) {
      throw new BadRequestException({
        code: FinanceErrors.AGREEMENT_DATE_ORDER,
        message: `The earlier version prices bills until ${existing.predecessorPricesUntil}, so these terms cannot start before ${addDays(existing.predecessorPricesUntil, 1)}.`,
        field: 'effectiveFrom',
      });
    }
    await this.assertCoversNoTaxedFee(schoolId, merged.coveredFeeTypes, context);
    await this.assertNoWideningAfterBilling(client, schoolId, existing, merged, context);

    if (dto.studentIds !== undefined) {
      await this.validateEnrollment(merged.studentIds, schoolId, context);
    }
    if (merged.familyId && (dto.familyId !== undefined || dto.studentIds !== undefined)) {
      await this.validateFamilyMembership(merged.familyId, merged.studentIds, schoolId, context);
    }

    // Review P2-2: 2 base Puts + 1 audit Put + 2/removed + 3/kept + 2/added transact items;
    // 30-out/30-in composes 122 — over DDB's 100-item transactWrite ceiling.
    // Fail fast with an operator-actionable 400 instead of a raw
    // ValidationException 500 mid-transact.
    {
      const oldIds = new Set(existing.studentIds);
      const newIds = new Set(merged.studentIds);
      const removed = existing.studentIds.filter((id) => !newIds.has(id)).length;
      const kept = existing.studentIds.filter((id) => newIds.has(id)).length;
      const added = merged.studentIds.filter((id) => !oldIds.has(id)).length;
      const projected = 3 + 2 * removed + 3 * kept + 2 * added;
      if (projected > 100) {
        throw new BadRequestException({
          code: FinanceErrors.AGREEMENT_VERSION_TOO_LARGE,
          message:
            `Membership change too large for one atomic versioning (${projected} transact items > 100). `
            + 'Split the change across smaller updates, or cancel and recreate the agreement.',
        });
      }
    }

    const now = new Date().toISOString();
    const newId = uuid();
    const newVersion = existing.version + 1;

    const newEntity: BillingAgreementEntity = {
      ...merged,
      entityKey: EntityKeyBuilder.agreement(schoolId, newId),
      agreementId: newId,
      versionParentId: existing.versionParentId || existing.agreementId,
      version: newVersion,
      status: 'active',
      approvedBy: context.userId,
      approvedAt: now,
      termsVersion: agreementTermsVersionOf(existing) + 1,
      statusHistory: [
        {
          from: 'active',
          to: 'active',
          changedAt: now,
          changedBy: context.userId,
          reason: `Versioned from ${existing.agreementId} (v${existing.version})`,
        },
      ],
      gsi1sk: agreementGsi1sk('active', merged.effectiveFrom),
      ...(changeFrom && { predecessorId: existing.agreementId, predecessorPricesUntil: addDays(changeFrom, -1) }),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
    };

    const supersededOld: BillingAgreementEntity = {
      ...existing,
      status: 'superseded',
      ...(changeFrom && { pricesUntil: addDays(changeFrom, -1) }),
      statusHistory: [
        ...(existing.statusHistory ?? []),
        {
          from: 'active',
          to: 'superseded',
          changedAt: now,
          changedBy: context.userId,
          reason: `Superseded by ${newId} (v${newVersion})`,
        },
      ],
      gsi1sk: agreementGsi1sk('superseded', existing.effectiveFrom),
      updatedAt: now,
      updatedBy: context.userId,
    };

    const tableName = this.dynamoDBClient.getTableName();
    const items: any[] = [];
    const descriptors: TransactItemDescriptor[] = [];

    items.push({ Put: { TableName: tableName, Item: newEntity as any } });
    descriptors.push({ kind: 'agreement' });

    items.push({
      Put: {
        TableName: tableName,
        Item: supersededOld as any,
        ConditionExpression: 'version = :expectedVersion AND #st = :active',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':expectedVersion': existing.version,
          ':active': 'active',
        },
      },
    });
    descriptors.push({ kind: 'agreement' });

    const oldSet = new Set(existing.studentIds);
    const newSet = new Set(merged.studentIds);

    // Round-3 C4 — ADDED students may carry a naturally-expired lock from
    // a previous term (30-day TTL grace, review F7). activate() reclaims
    // those; mirror it here so adding a student while versioning doesn't
    // spurious-409 AGREEMENT_OVERLAP until the TTL clears. Kept students
    // are lock Updates (not conditional Puts) and need no reclaim.
    const addedStudentIds = merged.studentIds.filter((id) => !oldSet.has(id));
    if (addedStudentIds.length > 0) {
      await this.reclaimExpiredLocks(client, schoolId, addedStudentIds, today, context);
    }

    // A change from a later date keeps the old version's pointers, cut to
    // its last pricing day: the resolver reaches it through them, and the
    // create-time overlap check still sees the student covered until then.
    const oldWindow = changeFrom
      ? { ...existing, status: 'active' as const, effectiveTo: addDays(changeFrom, -1) }
      : undefined;
    for (const removed of existing.studentIds.filter((id) => !newSet.has(id))) {
      if (oldWindow) {
        items.push(this.buildPointerPut(tableName, schoolId, removed, oldWindow, context));
        descriptors.push({ kind: 'pointer-put', studentId: removed });
      } else {
        items.push({
          Delete: {
            TableName: tableName,
            Key: {
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.agreementMember(schoolId, removed, existing.agreementId),
            },
          },
        });
        descriptors.push({ kind: 'pointer-delete', studentId: removed });
      }
      items.push({
        Delete: {
          TableName: tableName,
          Key: {
            tenantId: context.tenantId,
            entityKey: EntityKeyBuilder.agreementActiveLock(schoolId, removed),
          },
          ConditionExpression: 'attribute_not_exists(entityKey) OR agreementId = :oldId',
          ExpressionAttributeValues: { ':oldId': existing.agreementId },
        },
      });
      descriptors.push({ kind: 'lock-delete', studentId: removed });
    }

    for (const studentId of merged.studentIds) {
      const isKept = oldSet.has(studentId);
      if (isKept && oldWindow) {
        items.push(this.buildPointerPut(tableName, schoolId, studentId, oldWindow, context));
        descriptors.push({ kind: 'pointer-put', studentId });
      } else if (isKept) {
        items.push({
          Delete: {
            TableName: tableName,
            Key: {
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.agreementMember(
                schoolId,
                studentId,
                existing.agreementId,
              ),
            },
          },
        });
        descriptors.push({ kind: 'pointer-delete', studentId });
      }
      items.push(this.buildPointerPut(tableName, schoolId, studentId, newEntity, context));
      descriptors.push({ kind: 'pointer-put', studentId });

      if (isKept) {
        items.push({
          Update: {
            TableName: tableName,
            Key: {
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.agreementActiveLock(schoolId, studentId),
            },
            UpdateExpression:
              'SET agreementId = :newId, effectiveTo = :effectiveTo, #ttl = :ttl',
            ConditionExpression: 'agreementId = :oldId',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: {
              ':newId': newId,
              ':oldId': existing.agreementId,
              ':effectiveTo': merged.effectiveTo,
              ':ttl': createAgreementActiveLockEntity(
                context.tenantId,
                schoolId,
                studentId,
                { agreementId: newId, effectiveTo: merged.effectiveTo },
                context.userId,
              ).ttl,
            },
          },
        });
        descriptors.push({ kind: 'lock-update', studentId });
      } else {
        const lock = createAgreementActiveLockEntity(
          context.tenantId,
          schoolId,
          studentId,
          { agreementId: newId, effectiveTo: merged.effectiveTo },
          context.userId,
        );
        items.push({
          Put: {
            TableName: tableName,
            Item: lock as any,
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        });
        descriptors.push({ kind: 'lock-put', studentId });
      }
    }

    items.push({
      Put: {
        TableName: tableName,
        Item: agreementAuditFor(context.tenantId, newEntity, 'versioned', this.actor(context), {
          reason: changeFrom
            ? `Versioned from ${existing.agreementId} for bills from ${changeFrom} (${changedFields.join(', ')}): ${dto.reason}`
            : `Versioned from ${existing.agreementId}: ${changedFields.join(', ')}`,
          occurredAt: now,
        }) as any,
      },
    });
    descriptors.push({ kind: 'audit' });

    await this.executeTransact(client, items, descriptors);

    this.eventsService
      .publishAgreementVersioned(
        context.tenantId,
        schoolId,
        existing.agreementId,
        newId,
        newVersion,
        changedFields,
      )
      .catch((err) => this.logger.error(`Failed to publish AgreementVersioned: ${err.message}`));

    this.auditLogger.log(
      AuditAction.AGREEMENT_VERSIONED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'AGREEMENT', id: newId, name: newEntity.title },
      {
        schoolId,
        previousId: existing.agreementId,
        previousVersion: existing.version,
        newVersion,
        versionParentId: newEntity.versionParentId,
        changedFields,
        ...(changeFrom && { changeFrom, reason: dto.reason }),
        ...(dateWarnings.length > 0 && { acknowledgedDateWarnings: dateWarnings }),
      },
    );

    return billingAgreementEntityToDto(newEntity, await this.schoolToday(context));
  }

  /**
   * #1489 — cancelling a version whose predecessor still prices bills
   * (a change from a later date not yet reached) stops the predecessor
   * too: from today bills go back to standard, and its students are free
   * for a new agreement.
   */
  private async cutPredecessor(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    agreement: BillingAgreementEntity,
    context: RequestContext,
    items: unknown[],
    descriptors: TransactItemDescriptor[],
  ): Promise<void> {
    if (!agreement.predecessorId || !agreement.predecessorPricesUntil) return;
    const today = await this.schoolToday(context);
    if (agreement.predecessorPricesUntil < today) return;
    const predecessor = await this.loadAgreement(client, context.tenantId, schoolId, agreement.predecessorId);
    if (!predecessor || predecessor.status !== 'superseded' || !predecessor.pricesUntil) return;
    const tableName = this.dynamoDBClient.getTableName();
    items.push({
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.agreement(schoolId, predecessor.agreementId) },
        UpdateExpression: 'SET pricesUntil = :cut',
        ConditionExpression: '#st = :superseded AND pricesUntil = :was',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':cut': addDays(today, -1), ':was': predecessor.pricesUntil, ':superseded': 'superseded' },
      },
    });
    descriptors.push({ kind: 'agreement' });
    for (const studentId of predecessor.studentIds) {
      items.push(this.buildPointerPut(tableName, schoolId, studentId, predecessor, context));
      descriptors.push({ kind: 'pointer-put', studentId });
    }
  }

  /**
   * #1489 — an in-force agreement whose new terms start on a later
   * `effectiveFrom` is a change from that date: the current version keeps
   * pricing bills dated before it. Returns that date, or undefined for a
   * change that replaces the terms at once.
   */
  private async datedChangeStart(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    existing: BillingAgreementEntity,
    dto: UpdateBillingAgreementDto,
    today: string,
    context: RequestContext,
  ): Promise<string | undefined> {
    const changeFrom = dto.effectiveFrom;
    if (!changeFrom || changeFrom <= existing.effectiveFrom || existing.effectiveFrom > today) return undefined;
    if (!dto.reason) {
      throw new BadRequestException({
        code: FinanceErrors.AGREEMENT_CHANGE_REASON_REQUIRED,
        message: 'Give a reason for changing the agreement from a later date.',
        field: 'reason',
      });
    }
    if (changeFrom > existing.effectiveTo) {
      throw new BadRequestException({
        code: FinanceErrors.AGREEMENT_DATE_OUT_OF_RANGE,
        message: `A change must start by the agreement's last day, ${existing.effectiveTo}.`,
        field: 'effectiveFrom',
      });
    }
    const lastBilledOn = await this.lastChainBillDate(client, schoolId, existing, context);
    if (lastBilledOn && changeFrom <= lastBilledOn) {
      throw new ConflictException({
        code: FinanceErrors.CHANGE_BEFORE_LAST_BILL,
        message: `This agreement already priced a bill dated ${lastBilledOn}. The change must start after it.`,
        lastBilledOn,
      });
    }
    return changeFrom;
  }

  /** The latest bill date this chain priced (drafts included: their prices are already set). */
  private async lastChainBillDate(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    schoolId: string,
    agreement: BillingAgreementEntity,
    context: RequestContext,
  ): Promise<string | undefined> {
    const chainId = agreementChainIdOf(agreement);
    let last: string | undefined;
    for (const studentId of agreement.studentIds) {
      const invoices = await this.queryStudentInvoicesExhaustive(
        client, studentId, 'schoolId = :schoolId AND agreementChainId = :chainId', { ':schoolId': schoolId, ':chainId': chainId }, undefined, context,
      );
      for (const inv of invoices) {
        if ((inv as { isActive?: boolean }).isActive === false || inv.status === 'cancelled') continue;
        const day = (inv.issuedDate || inv.createdAt || '').slice(0, 10);
        if (day && (!last || day > last)) last = day;
      }
    }
    return last;
  }
}
