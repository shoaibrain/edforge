import { createHash } from 'crypto';
import { v4 as uuid } from 'uuid';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import type {
  CreateMoneyRequestDto,
  MoneyRequest,
  MoneyRequestKind,
  MoneyRequestStatus,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { DiscountRuleEntity } from '../common/entities/discount-rule.entity';
import {
  MoneyRequestEntity,
  createMoneyRequestEntity,
  moneyRequestEntityToDto,
  moneyRequestGsi1sk,
  moneyRequestKey,
} from '../common/entities/money-request.entity';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { assertMayAsk, assertMayDecide, moneyStanding, type MoneyKind } from '../common/utils/money-approval';
import { resolveTenantCurrency } from '../common/utils/tenant-currency';
import { addMoney } from '../common/utils/money';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { validatePlan, type InstalmentInput } from '../instalment-plans/instalment-plan';
import { CreditNotesService, assertCreditNoteReasonAllowed } from '../credit-notes/credit-notes.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';
import { InstalmentPlansService } from '../instalment-plans/instalment-plans.service';
import { DiscountRulesService } from '../discount-rules/discount-rules.service';
import { discountChangeRaises } from '../discount-rules/discount-change';

/** An approval interrupted after it claimed the request (the function stopped) may be retried after this. */
const STALE_APPROVING_MS = 10 * 60 * 1000;
const OPEN: ReadonlySet<MoneyRequestStatus> = new Set(['pending', 'approving']);
const VOIDABLE_INVOICE = new Set(['issued', 'partially_paid', 'overdue']);

type Facts = Pick<MoneyRequestEntity, 'amount' | 'currency' | 'studentIds' | 'targetId' | 'details'>;

/**
 * #2357 — requests for the principal (switch `finMoneyApprovals`): ask,
 * approve, decline, withdraw. Approving makes the change as the principal,
 * through the same service call (and so the same checks) as making it
 * directly; until then nothing it names changes.
 */
@Injectable()
export class MoneyRequestsService {
  private readonly logger = new Logger(MoneyRequestsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly creditNotes: CreditNotesService,
    private readonly invoices: InvoicesService,
    private readonly payments: PaymentsService,
    private readonly plans: InstalmentPlansService,
    private readonly discountRules: DiscountRulesService,
  ) {}

  async create(schoolId: string, dto: CreateMoneyRequestDto, context: RequestContext): Promise<MoneyRequest> {
    assertMayAsk(await moneyStanding(this.identityClient, schoolId, context), dto.kind);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const bodyHash = createHash('sha256').update(JSON.stringify({ ...dto, idempotencyKey: undefined })).digest('hex');
    const requestId = dto.idempotencyKey ? this.idFor(context, schoolId, dto.idempotencyKey) : uuid();

    if (dto.idempotencyKey) {
      const replay = await this.replay(client, context, schoolId, requestId, bodyHash);
      if (replay) return replay;
    }

    const facts = await this.factsAtAsk(client, schoolId, dto, context);
    if (facts.targetId) await this.assertNoOpenRequest(client, schoolId, dto.kind, facts.targetId, context);

    const entity = createMoneyRequestEntity(
      context.tenantId,
      schoolId,
      requestId,
      { kind: dto.kind, reason: dto.reason, bodyHash, ...facts },
      context.userId,
    );
    try {
      await this.dynamoDBClient.putItemWithAudit(
        client,
        entity,
        buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
          action: 'money_request.created',
          subjectType: 'MONEY_REQUEST',
          subjectId: requestId,
          schoolId,
          ...(entity.studentIds.length === 1 ? { studentId: entity.studentIds[0] } : {}),
          reason: dto.reason,
          amount: entity.amount,
          refs: { kind: dto.kind, ...(facts.targetId ? { targetId: facts.targetId } : {}) },
          after: { status: 'pending' },
        }, context),
        'attribute_not_exists(entityKey)',
      );
    } catch (err) {
      const replay = dto.idempotencyKey && (await this.replay(client, context, schoolId, requestId, bodyHash));
      if (replay) return replay;
      throw err;
    }
    return moneyRequestEntityToDto(entity) as MoneyRequest;
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: { status?: string; kind?: string; limit?: number; cursor?: string } = {},
  ): Promise<{ items: MoneyRequest[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await queryGSIMatches<MoneyRequestEntity>(this.dynamoDBClient, client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), {
      skPrefix: options.status ? `MONEY_REQUEST#${options.status}#` : 'MONEY_REQUEST#',
      ...(options.kind
        ? { filterExpression: '#k = :kind', expressionAttributeValues: { ':kind': options.kind }, expressionAttributeNames: { '#k': 'kind' } }
        : {}),
      limit: options.limit || 50,
      cursor: options.cursor,
      scanIndexForward: false,
    });
    return {
      items: result.items.filter((e) => e.schoolId === schoolId).map((e) => moneyRequestEntityToDto(e) as MoneyRequest),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      ...(result.partial ? { partial: true } : {}),
    };
  }

  async get(schoolId: string, requestId: string, context: RequestContext): Promise<MoneyRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return moneyRequestEntityToDto(await this.existing(client, context, schoolId, requestId)) as MoneyRequest;
  }

  async approve(schoolId: string, requestId: string, notes: string | undefined, context: RequestContext): Promise<MoneyRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const request = await this.existing(client, context, schoolId, requestId);
    assertMayDecide(await moneyStanding(this.identityClient, schoolId, context), request.kind, request.requestedBy, context, 'approve');
    if (request.requestedBy === context.userId) context.noSecondPerson = true;
    const stale = request.status === 'approving' && Date.now() - Date.parse(request.updatedAt) > STALE_APPROVING_MS;
    if (request.status !== 'pending' && !stale) throw this.notPending(request);

    const claimed = await this.transition(client, context, request, 'approving', {}, undefined, false);
    let resultId: string;
    try {
      resultId = await this.carryOut(client, schoolId, claimed, context);
    } catch (err) {
      await this.transition(client, context, claimed, 'pending', {}, undefined, false).catch((revert: unknown) => {
        this.logger.error(`money request ${requestId}: could not return to pending after a failed approval: ${revert instanceof Error ? revert.message : String(revert)}`);
      });
      throw err;
    }
    const now = new Date().toISOString();
    const done = await this.transition(client, context, claimed, 'approved', {
      decidedBy: context.userId,
      decidedAt: now,
      resultId,
      ...(notes ? { approvalNotes: notes } : {}),
    }, notes);
    return moneyRequestEntityToDto(done) as MoneyRequest;
  }

  async decline(schoolId: string, requestId: string, reason: string, context: RequestContext): Promise<MoneyRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const request = await this.existing(client, context, schoolId, requestId);
    assertMayDecide(await moneyStanding(this.identityClient, schoolId, context), request.kind, request.requestedBy, context, 'decline');
    if (request.status !== 'pending') throw this.notPending(request);
    const done = await this.transition(client, context, request, 'declined', {
      decidedBy: context.userId,
      decidedAt: new Date().toISOString(),
      declineReason: reason,
    }, reason);
    return moneyRequestEntityToDto(done) as MoneyRequest;
  }

  async withdraw(schoolId: string, requestId: string, context: RequestContext): Promise<MoneyRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const request = await this.existing(client, context, schoolId, requestId);
    if (request.requestedBy !== context.userId) {
      throw new ForbiddenException({
        code: FinanceErrors.MONEY_REQUEST_NOT_REQUESTER,
        message: 'Only the person who asked can withdraw this request.',
        params: { requestId },
      });
    }
    if (request.status !== 'pending') throw this.notPending(request);
    const done = await this.transition(client, context, request, 'withdrawn', { decidedAt: new Date().toISOString() });
    return moneyRequestEntityToDto(done) as MoneyRequest;
  }

  /** The waiting requests at a school, for the approvals list. */
  async waiting(schoolId: string, context: RequestContext, limit: number) {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return queryGSIMatches<MoneyRequestEntity>(this.dynamoDBClient, client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), {
      skPrefix: 'MONEY_REQUEST#pending#',
      match: (r) => r.entityType === 'MONEY_REQUEST' && r.schoolId === schoolId && r.status === 'pending',
      limit,
    });
  }

  /** The void requests not yet decided for any of these invoices. */
  async openVoidRequests(schoolId: string, invoiceIds: string[], context: RequestContext): Promise<MoneyRequestEntity[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const pages = await Promise.all(
      [...OPEN].map((status) =>
        queryGSIMatches<MoneyRequestEntity>(this.dynamoDBClient, client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), {
          skPrefix: `MONEY_REQUEST#${status}#`,
          match: (r) => r.entityType === 'MONEY_REQUEST' && r.schoolId === schoolId && r.kind === 'invoice_void' && invoiceIds.includes(r.targetId!),
          limit: invoiceIds.length,
        }),
      ),
    );
    return pages.flatMap((p) => p.items);
  }

  // ---------------------------------------------------------------------------

  /**
   * Makes the change as the principal. Safe to run again for the same request:
   * a credit note, plan or new discount rule takes the request's id, so a
   * second run finds it instead of making another; a void, bounce or rule
   * change already made is taken as done.
   */
  private async carryOut(client: any, schoolId: string, request: MoneyRequestEntity, context: RequestContext): Promise<string> {
    const as: RequestContext = { ...context, moneyRequestId: request.requestId };
    const id = request.requestId;
    switch (request.kind) {
      case 'credit_note': {
        const key = `CREDIT_NOTE#${schoolId}#${id}`;
        return this.once(client, context, key, id, () => this.creditNotes.create(schoolId, request.details!.creditNote as any, as, { creditNoteId: id }));
      }
      case 'instalment_plan': {
        const key = `INSTALMENT#${schoolId}#${id}`;
        return this.once(client, context, key, id, () => this.plans.create(schoolId, request.details!.plan as any, as, { planId: id }));
      }
      case 'discount_rule': {
        const key = EntityKeyBuilder.discountRule(schoolId, id);
        return this.once(client, context, key, id, () => this.discountRules.create(schoolId, request.details!.discountRule as any, as, { discountRuleId: id }));
      }
      case 'invoice_void': {
        const invoice = await this.dynamoDBClient.getItem<InvoiceEntity>(client, context.tenantId, EntityKeyBuilder.invoice(schoolId, request.targetId!), { consistentRead: true });
        if (invoice?.status !== 'cancelled') {
          await this.invoices.update(schoolId, request.targetId!, { status: 'cancelled', reason: request.reason } as any, as);
        }
        return request.targetId!;
      }
      case 'payment_void': {
        const payment = await this.paymentNow(client, schoolId, request.targetId!, context);
        if (payment?.status !== 'cancelled') await this.payments.voidPayment(schoolId, request.targetId!, request.reason, as);
        return request.targetId!;
      }
      case 'cheque_bounce': {
        const payment = await this.paymentNow(client, schoolId, request.targetId!, context);
        if (payment?.clearance !== 'bounced') {
          await this.payments.setChequeClearance(schoolId, request.targetId!, { outcome: 'bounced', reason: request.reason } as any, as);
        }
        return request.targetId!;
      }
      case 'discount_rule_change': {
        const rule = await this.dynamoDBClient.getItem<DiscountRuleEntity>(client, context.tenantId, EntityKeyBuilder.discountRule(schoolId, request.targetId!), { consistentRead: true });
        const change = request.details!.discountRuleChange as Record<string, unknown>;
        const applied = rule && Object.entries(change).every(([k, v]) => JSON.stringify((rule as any)[k] ?? null) === JSON.stringify(v ?? null));
        if (!applied) await this.discountRules.update(schoolId, request.targetId!, change as any, as);
        return request.targetId!;
      }
    }
  }

  /** Creates the record under `key` unless an earlier run of this approval already did. */
  private async once(client: any, context: RequestContext, key: string, id: string, make: () => Promise<{ id: string }>): Promise<string> {
    const found = () => this.dynamoDBClient.getItem(client, context.tenantId, key, { consistentRead: true });
    if (await found()) return id;
    try {
      return (await make()).id;
    } catch (err) {
      if (await found()) return id;
      throw err;
    }
  }

  private paymentNow(client: any, schoolId: string, paymentId: string, context: RequestContext): Promise<PaymentEntity | null> {
    return this.dynamoDBClient.getItem<PaymentEntity>(client, context.tenantId, EntityKeyBuilder.payment(schoolId, paymentId), { consistentRead: true });
  }

  private async factsAtAsk(client: any, schoolId: string, dto: CreateMoneyRequestDto, context: RequestContext): Promise<Facts> {
    switch (dto.kind) {
      case 'credit_note': {
        const creditNote = dto.creditNote!;
        await assertCreditNoteReasonAllowed(creditNote.type, context.tenantId);
        await this.account(client, context, schoolId, creditNote.studentId);
        const currency = await resolveTenantCurrency(this.identityClient, creditNote.currency, context);
        return { amount: creditNote.amount, currency, studentIds: [creditNote.studentId], details: { creditNote } };
      }
      case 'instalment_plan': {
        const plan = dto.plan!;
        const account = await this.account(client, context, schoolId, plan.studentId);
        const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
        const instalments = plan.instalments as InstalmentInput[];
        const problem = validatePlan(instalments, account.balance, localIsoDate(timeZone));
        if (problem) throw new BadRequestException({ code: `INSTALMENT_PLAN_${problem}`, message: `This plan cannot be made: ${problem}.` });
        const currency = await resolveTenantCurrency(this.identityClient, undefined, context);
        return { amount: addMoney(...instalments.map((i) => i.amount)), currency, studentIds: [plan.studentId], details: { plan } };
      }
      case 'invoice_void': {
        const invoiceId = dto.invoiceId!;
        const invoice = await this.dynamoDBClient.getItem<InvoiceEntity>(client, context.tenantId, EntityKeyBuilder.invoice(schoolId, invoiceId));
        if (!invoice) throw new NotFoundException({ code: FinanceErrors.INVOICE_NOT_FOUND, message: `Invoice ${invoiceId} not found` });
        if (!VOIDABLE_INVOICE.has(invoice.status) || (invoice.amountPaid ?? 0) > 0) {
          throw this.targetInvalid(dto.kind, (invoice.amountPaid ?? 0) > 0
            ? 'This invoice holds payments. Void or refund them first.'
            : `A ${invoice.status} invoice is not voided through a request.`, { status: invoice.status, amountPaid: invoice.amountPaid ?? 0 });
        }
        return { amount: invoice.amountDue, currency: invoice.currency, studentIds: [invoice.studentId], targetId: invoiceId };
      }
      case 'cheque_bounce': {
        const paymentId = dto.paymentId!;
        const payment = await this.dynamoDBClient.getItem<PaymentEntity>(client, context.tenantId, EntityKeyBuilder.payment(schoolId, paymentId));
        if (!payment) throw new NotFoundException({ code: FinanceErrors.PAYMENT_NOT_FOUND, message: `Payment ${paymentId} not found` });
        if (payment.gateway !== 'cheque') throw this.targetInvalid(dto.kind, 'Only a cheque payment can bounce.', { gateway: payment.gateway ?? null });
        if (payment.status !== 'completed' || payment.clearance === 'cleared' || payment.clearance === 'bounced') {
          throw this.targetInvalid(dto.kind, 'This cheque is already settled.', { status: payment.status, clearance: payment.clearance ?? null });
        }
        if (!(await this.payments.isPastDayClose(client, schoolId, payment, context))) {
          throw new BadRequestException({
            code: FinanceErrors.PAYMENT_VOID_NEEDS_NO_APPROVAL,
            message: "This cheque is from today and the day isn't closed. Mark it bounced directly, with the reason.",
          });
        }
        return { amount: payment.amount, currency: payment.currency, studentIds: await this.paymentStudents(client, schoolId, payment, context), targetId: paymentId };
      }
      case 'discount_rule': {
        const rule = dto.discountRule!;
        const currency = await resolveTenantCurrency(this.identityClient, undefined, context);
        return { amount: rule.type === 'fixed' ? rule.value : 0, currency, studentIds: [], details: { discountRule: rule } };
      }
      case 'discount_rule_change': {
        const ruleId = dto.discountRuleId!;
        const rule = await this.dynamoDBClient.getItem<DiscountRuleEntity>(client, context.tenantId, EntityKeyBuilder.discountRule(schoolId, ruleId));
        if (!rule) throw new NotFoundException({ code: FinanceErrors.DISCOUNT_RULE_NOT_FOUND, message: `Discount rule ${ruleId} not found` });
        const change = dto.discountRuleChange!;
        if (!discountChangeRaises(rule, change)) {
          throw new BadRequestException({
            code: FinanceErrors.DISCOUNT_RULE_CHANGE_NEEDS_NO_APPROVAL,
            message: 'This change gives no more off. Make it directly.',
          });
        }
        const currency = await resolveTenantCurrency(this.identityClient, undefined, context);
        const type = change.type ?? rule.type;
        return { amount: type === 'fixed' ? (change.value ?? rule.value) : 0, currency, studentIds: [], targetId: ruleId, details: { discountRuleChange: change } };
      }
      case 'payment_void': {
        const paymentId = dto.paymentId!;
        const payment = await this.dynamoDBClient.getItem<PaymentEntity>(client, context.tenantId, EntityKeyBuilder.payment(schoolId, paymentId));
        if (!payment) throw new NotFoundException({ code: FinanceErrors.PAYMENT_NOT_FOUND, message: `Payment ${paymentId} not found` });
        if (payment.status !== 'completed') throw this.targetInvalid(dto.kind, `A ${payment.status} payment cannot be voided.`, { status: payment.status });
        if (!(await this.payments.isPastDayClose(client, schoolId, payment, context))) {
          throw new BadRequestException({
            code: FinanceErrors.PAYMENT_VOID_NEEDS_NO_APPROVAL,
            message: "This payment is from today and the day isn't closed. Void it directly.",
          });
        }
        return { amount: payment.amount, currency: payment.currency, studentIds: await this.paymentStudents(client, schoolId, payment, context), targetId: paymentId };
      }
    }
  }

  private async paymentStudents(client: any, schoolId: string, payment: PaymentEntity, context: RequestContext): Promise<string[]> {
    if (payment.studentId) return [payment.studentId];
    const ids = new Set<string>();
    for (const a of payment.applications ?? []) {
      if (a.targetType === 'opening_balance' && a.studentId) ids.add(a.studentId);
      if (a.targetType === 'invoice') {
        const invoice = await this.dynamoDBClient.getItem<InvoiceEntity>(client, context.tenantId, EntityKeyBuilder.invoice(schoolId, a.invoiceId));
        if (invoice?.studentId) ids.add(invoice.studentId);
      }
    }
    return [...ids];
  }

  private async account(client: any, context: RequestContext, schoolId: string, studentId: string): Promise<BillingAccountEntity> {
    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(client, context.tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId));
    if (!account) throw new NotFoundException(`Billing account for student ${studentId} not found in school ${schoolId}`);
    return account;
  }

  private async assertNoOpenRequest(client: any, schoolId: string, kind: MoneyRequestKind, targetId: string, context: RequestContext): Promise<void> {
    for (const status of OPEN) {
      const open = await queryGSIMatches<MoneyRequestEntity>(this.dynamoDBClient, client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), {
        skPrefix: `MONEY_REQUEST#${status}#`,
        match: (r) => r.entityType === 'MONEY_REQUEST' && r.schoolId === schoolId && r.kind === kind && r.targetId === targetId,
        limit: 1,
      });
      if (open.items.length > 0) {
        throw new ConflictException({
          code: FinanceErrors.MONEY_REQUEST_ALREADY_OPEN,
          message: 'A request for this is already waiting for the principal.',
          params: { requestId: open.items[0].requestId },
        });
      }
    }
  }

  private idFor(context: RequestContext, schoolId: string, key: string): string {
    const h = createHash('sha256').update(`money-request:${context.tenantId}:${schoolId}:${context.userId}:${key}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

  private async replay(client: any, context: RequestContext, schoolId: string, requestId: string, bodyHash: string): Promise<MoneyRequest | null> {
    const prior = await this.dynamoDBClient.getItem<MoneyRequestEntity>(client, context.tenantId, moneyRequestKey(schoolId, requestId), { consistentRead: true });
    if (!prior) return null;
    if (prior.bodyHash !== bodyHash) {
      throw new ConflictException({
        code: FinanceErrors.MONEY_REQUEST_KEY_REUSED,
        message: 'This idempotency key was already used for a different request.',
      });
    }
    return moneyRequestEntityToDto(prior) as MoneyRequest;
  }

  private async existing(client: any, context: RequestContext, schoolId: string, requestId: string): Promise<MoneyRequestEntity> {
    const e = await this.dynamoDBClient.getItem<MoneyRequestEntity>(client, context.tenantId, moneyRequestKey(schoolId, requestId), { consistentRead: true });
    if (!e || e.schoolId !== schoolId) {
      throw new NotFoundException({ code: FinanceErrors.MONEY_REQUEST_NOT_FOUND, message: `Money request ${requestId} not found` });
    }
    return e;
  }

  private notPending(request: MoneyRequestEntity) {
    return new ConflictException({
      code: FinanceErrors.MONEY_REQUEST_NOT_PENDING,
      message: `This request is ${request.status}.`,
      params: { status: request.status },
    });
  }

  private targetInvalid(kind: MoneyRequestKind, message: string, params: Record<string, unknown>) {
    return new BadRequestException({ code: FinanceErrors.MONEY_REQUEST_TARGET_INVALID, message, params: { kind, ...params } });
  }

  /**
   * One version-conditioned status change. The terminal steps write an audit
   * row; the internal claim and its release (`approving`, back to `pending`) do not.
   */
  private async transition(
    client: any,
    context: RequestContext,
    request: MoneyRequestEntity,
    to: MoneyRequestStatus,
    fields: Partial<MoneyRequestEntity>,
    reason?: string,
    audited = true,
  ): Promise<MoneyRequestEntity> {
    const now = new Date().toISOString();
    const set = ['#s = :to', 'updatedAt = :now', 'updatedBy = :by', 'gsi1sk = :sk', '#v = #v + :one'];
    const values: Record<string, unknown> = {
      ':to': to, ':now': now, ':by': context.userId, ':sk': moneyRequestGsi1sk(to, request.requestedAt),
      ':one': 1, ':version': request.version, ':from': request.status,
    };
    const names: Record<string, string> = { '#s': 'status', '#v': 'version' };
    for (const [k, v] of Object.entries(fields)) {
      set.push(`#f_${k} = :f_${k}`);
      names[`#f_${k}`] = k;
      values[`:f_${k}`] = v;
    }
    const key = request.entityKey;
    const condition = '#v = :version AND #s = :from';
    if (!audited) {
      return this.dynamoDBClient.updateItem<MoneyRequestEntity>(client, context.tenantId, key, `SET ${set.join(', ')}`, values, condition, names);
    }
    const action = to === 'approved' ? 'money_request.approved' : to === 'declined' ? 'money_request.declined' : 'money_request.withdrawn';
    return this.dynamoDBClient.updateItemWithAudit<MoneyRequestEntity>(
      client,
      context.tenantId,
      key,
      `SET ${set.join(', ')}`,
      values,
      condition,
      names,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action,
        subjectType: 'MONEY_REQUEST',
        subjectId: request.requestId,
        schoolId: request.schoolId,
        ...(request.studentIds.length === 1 ? { studentId: request.studentIds[0] } : {}),
        reason,
        amount: request.amount,
        refs: { kind: request.kind, ...(request.targetId ? { targetId: request.targetId } : {}), ...(fields.resultId ? { resultId: fields.resultId } : {}) },
        before: { status: request.status },
        after: { status: to },
      }, context),
    );
  }
}
