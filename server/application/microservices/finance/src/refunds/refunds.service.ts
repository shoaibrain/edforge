import { createHash } from 'crypto';
import { v4 as uuid } from 'uuid';
import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { RefundRequestEntity, RefundStatus, createRefundRequestEntity } from '../common/entities/refund-request.entity';
import { PaymentEntity, PaymentApplication, RefundIdempotencySentinel } from '../common/entities/payment.entity';
import { addMoney, cmpMoney, fromPaisa, subMoney, sumMoney, toPaisa } from '../common/utils/money';
import type { TransactItem } from '../common/services/dynamodb-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { paidPerInvoice, refundWouldStrandMoney, refundedFromInvoice } from '../payments/payment-shape';
import { PaymentsService } from '../payments/payments.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { assertMayAsk, assertMayDecide, moneyRulesOn, moneyStanding } from '../common/utils/money-approval';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { queryGSIMatches } from '../common/services/query-gsi-matches';
import { refundRequestEntityToDto } from '../common/mappers/refund-request.mapper';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { AuditLoggerService, AuditAction } from '@app/logger';
import type { RefundRequest, CreateRefundRequestDto, Payment } from '@aibrains/shared-types';

function assertRefundRequestShape(dto: CreateRefundRequestDto): void {
  const problem = !dto.bills
    ? (!dto.invoiceId || dto.amount === undefined ? 'Name the bill and the amount, or send bills.' : null)
    : dto.invoiceId
      ? 'Send either invoiceId or bills, not both.'
      : !dto.returnMethod
        ? 'Say how the money goes back.'
        : new Set(dto.bills.map(b => b.invoiceId)).size !== dto.bills.length
          ? 'Each bill appears once.'
          : dto.amount !== undefined && cmpMoney(dto.amount, sumMoney(dto.bills, b => b.amount)) !== 0
            ? 'The amount must equal the bills added up.'
            : null;
  if (problem) throw new BadRequestException({ code: FinanceErrors.REFUND_REQUEST_SHAPE_INVALID, message: problem });
}

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly paymentsService: PaymentsService,
    private readonly identityClient: IdentityClientService,
  ) {}

  /** #2357 — while finMoneyApprovals is on, who may ask, decide and pay out. */
  private async standing(schoolId: string, context: RequestContext) {
    return (await moneyRulesOn(context)) ? moneyStanding(this.identityClient, schoolId, context) : null;
  }

  // ---------------------------------------------------------------------------
  // Status transition validation
  // ---------------------------------------------------------------------------

  private validateTransition(current: RefundStatus, target: RefundStatus): void {
    const allowed: Record<RefundStatus, RefundStatus[]> = {
      requested: ['pending_approval'],
      pending_approval: ['approved', 'rejected', 'withdrawn'],
      approved: ['processing', 'closed'],
      processing: ['completed', 'closed'],
      completed: [],
      rejected: [],
      withdrawn: [],
      closed: [],
    };
    if (!allowed[current]?.includes(target)) {
      throw new BadRequestException(`Cannot transition from ${current} to ${target}`);
    }
  }

  // ---------------------------------------------------------------------------
  // CRUD
  // ---------------------------------------------------------------------------

  async create(
    schoolId: string,
    dto: CreateRefundRequestDto,
    context: RequestContext,
  ): Promise<RefundRequest> {
    const standing = await this.standing(schoolId, context);
    if (!standing && (dto.bills || dto.returnMethod)) {
      throw new NotFoundException({ code: FinanceErrors.FEATURE_DISABLED, message: 'Cannot find resource', params: { flag: 'finMoneyApprovals' } });
    }
    if (standing) assertMayAsk(standing, 'refund');
    assertRefundRequestShape(dto);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const amount = dto.bills ? sumMoney(dto.bills, b => b.amount) : (dto.amount as number);
    const invoiceId = dto.bills ? dto.bills[0].invoiceId : (dto.invoiceId as string);

    const bodyHash = dto.idempotencyKey
      ? createHash('sha256').update(JSON.stringify({ ...dto, idempotencyKey: undefined })).digest('hex')
      : undefined;
    const refundId = dto.idempotencyKey ? this.requestIdFor(context, schoolId, dto.idempotencyKey) : uuid();
    if (bodyHash) {
      const replayed = await this.replay(client, context, schoolId, refundId, bodyHash);
      if (replayed) return replayed;
    }

    // Validate payment exists and amount is within bounds
    const paymentKey = EntityKeyBuilder.payment(schoolId, dto.paymentId);
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      paymentKey,
    );
    if (!payment) {
      throw new NotFoundException(`Payment ${dto.paymentId} not found`);
    }
    if (amount > payment.amount) {
      throw new BadRequestException(
        `Refund amount (${amount}) exceeds payment amount (${payment.amount})`,
      );
    }
    // #1879: a request is capped by what the payment can still give back:
    // its amount, less refunds already made, less requests still in flight.
    const refundedAlready = sumMoney(payment.refunds ?? [], r => (r.status === 'completed' ? r.amount : 0));
    // Every ask moves a count on the payment, so two asks that both read the
    // same open requests cannot both be saved.
    const asks = payment.refundAsks ?? 0;
    const inFlight = await this.openOnPayment(schoolId, dto.paymentId, context);
    const refundable = subMoney(subMoney(payment.amount, refundedAlready), inFlight.total);
    if (cmpMoney(amount, refundable) > 0) {
      throw new BadRequestException({
        code: FinanceErrors.REFUND_REQUEST_EXCEEDS_REFUNDABLE,
        message:
          `Only ${Math.max(refundable, 0)} of this payment can still be refunded `
          + `(${refundedAlready} already refunded, ${inFlight.total} in other open requests). Requested ${amount}.`,
        params: { requested: amount, refundable: Math.max(refundable, 0), refundedAlready, inFlight: inFlight.total },
      });
    }
    // Refused here, not when the request is later approved: the operator
    // should learn at once that this payment is corrected by voiding it.
    if (refundWouldStrandMoney(payment)) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED,
        message:
          'This payment settled a previous balance and has no invoice of its own, so it cannot be '
          + 'refunded. Void it instead, and record a new payment for any amount that should stand.',
      });
    }

    const targetInvoiceIds =
      payment.applicationInvoiceIds ??
      (payment.applications ?? [])
        .filter(
          (a): a is Extract<PaymentApplication, { targetType: 'invoice' }> =>
            a.targetType === 'invoice',
        )
        .map((a) => a.invoiceId);
    if (dto.bills) this.assertBillsFit(payment, dto.bills, inFlight.byInvoice);

    // EPIC-FB FB-4.5 — a multi-target family payment has studentId=null;
    // the refund request still names ONE invoice (dto.invoiceId), so
    // resolve the student from that invoice instead.
    let studentId = payment.studentId;
    if (!studentId) {
      // Review NOTE-B — dto.invoiceId drives the studentId attribution
      // (and the downstream credit note), so it must actually be one of
      // THIS payment's settled targets; otherwise a typo'd invoiceId
      // silently mis-attributes the refund to an unrelated student.
      if (!targetInvoiceIds.includes(invoiceId)) {
        throw new BadRequestException({
          code: FinanceErrors.INVALID_REFUND_TARGET,
          message:
            `Invoice ${invoiceId} is not a target of payment ${dto.paymentId}; ` +
            "the refund must name one of the payment's settled invoices.",
          paymentId: dto.paymentId,
          invoiceId,
        });
      }

      const invoice = await this.dynamoDBClient.getItem<{ studentId: string }>(
        client,
        context.tenantId,
        EntityKeyBuilder.invoice(schoolId, invoiceId),
      );
      if (!invoice) {
        throw new NotFoundException(`Invoice ${invoiceId} not found`);
      }
      studentId = invoice.studentId;
    }

    const entity = createRefundRequestEntity(
      context.tenantId,
      schoolId,
      {
        paymentId: dto.paymentId,
        invoiceId,
        studentId,
        amount,
        currency: payment.currency,
        reason: dto.reason,
        bills: dto.bills,
        returnMethod: dto.returnMethod,
        bodyHash,
      },
      context.userId,
      refundId,
    );

    try {
      await this.dynamoDBClient.putItemWithAudit(
        client,
        entity,
        buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
          action: 'refund_request.created',
          subjectType: 'REFUND_REQUEST',
          subjectId: entity.refundId,
          schoolId,
          studentId,
          reason: dto.reason,
          amount,
          refs: { paymentId: dto.paymentId, invoiceId },
          after: { status: entity.status },
        }, context),
        bodyHash ? 'attribute_not_exists(entityKey)' : undefined,
        [{
          Update: {
            TableName: this.dynamoDBClient.getTableName(),
            Key: { tenantId: context.tenantId, entityKey: paymentKey },
            UpdateExpression: 'SET refundAsks = :next',
            ConditionExpression: asks ? 'refundAsks = :seen' : 'attribute_not_exists(refundAsks)',
            ExpressionAttributeValues: { ':next': asks + 1, ...(asks ? { ':seen': asks } : {}) },
          },
        }],
      );
    } catch (err) {
      const replayed = bodyHash && (await this.replay(client, context, schoolId, refundId, bodyHash));
      if (replayed) return replayed;
      if ((err as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: 'Another refund was asked for on this payment at the same moment. Check it, then try again.',
        });
      }
      throw err;
    }

    this.auditLogger.log(
      AuditAction.REFUND_REQUESTED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: entity.refundId },
      { schoolId, paymentId: dto.paymentId, amount, reason: dto.reason },
    );

    return refundRequestEntityToDto(entity);
  }

  /** #2363 — each named bill was paid by this payment and still has what is asked of it. */
  private assertBillsFit(
    payment: PaymentEntity,
    bills: Array<{ invoiceId: string; amount: number }>,
    openByInvoice: Map<string, number>,
  ): void {
    const paid = paidPerInvoice(payment);
    for (const bill of bills) {
      const onBill = paid.get(bill.invoiceId);
      if (onBill === undefined) {
        throw new BadRequestException({
          code: FinanceErrors.INVALID_REFUND_TARGET,
          message: `Invoice ${bill.invoiceId} is not a target of payment ${payment.paymentId}.`,
          paymentId: payment.paymentId,
          invoiceId: bill.invoiceId,
        });
      }
      const left = subMoney(subMoney(onBill, refundedFromInvoice(payment, bill.invoiceId)), openByInvoice.get(bill.invoiceId) ?? 0);
      if (cmpMoney(bill.amount, left) > 0) {
        throw new BadRequestException({
          code: FinanceErrors.REFUND_REQUEST_BILL_EXCEEDS,
          message: `Only ${Math.max(left, 0)} can still be refunded from this bill. Requested ${bill.amount}.`,
          params: { invoiceId: bill.invoiceId, requested: bill.amount, refundable: Math.max(left, 0) },
        });
      }
    }
  }

  private requestIdFor(context: RequestContext, schoolId: string, key: string): string {
    const h = createHash('sha256').update(`refund-request-key:${context.tenantId}:${schoolId}:${context.userId}:${key}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

  private async replay(client: any, context: RequestContext, schoolId: string, refundId: string, bodyHash: string): Promise<RefundRequest | null> {
    const prior = await this.dynamoDBClient.getItem<RefundRequestEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.refundRequest(schoolId, refundId),
      { consistentRead: true },
    );
    if (!prior) return null;
    if (prior.bodyHash !== bodyHash) {
      throw new ConflictException({
        code: FinanceErrors.MONEY_REQUEST_KEY_REUSED,
        message: 'This idempotency key was already used for a different refund request.',
      });
    }
    return refundRequestEntityToDto(prior);
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: { status?: string; limit?: number; cursor?: string } = {},
  ): Promise<{ items: RefundRequest[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const filterParts: string[] = [];
    const filterValues: Record<string, any> = {};

    if (options.status) {
      filterParts.push('#s = :status');
      filterValues[':status'] = options.status;
    }

    const filterExprNames: Record<string, string> | undefined = options.status
      ? { '#s': 'status' }
      : undefined;

    const result = await queryGSIMatches<RefundRequestEntity>(this.dynamoDBClient, client, 'GSI1', gsi1pk, {
      skPrefix: 'REFUND',
      ...(options.status
        ? {
            filterExpression: filterParts.join(' AND '),
            expressionAttributeValues: filterValues,
            expressionAttributeNames: filterExprNames,
          }
        : {}),
      limit: options.limit || 50,
      cursor: options.cursor,
    });

    return {
      items: result.items.map(refundRequestEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      ...(result.partial ? { partial: true } : {}),
    };
  }

  async get(
    schoolId: string,
    refundId: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.refundRequest(schoolId, refundId);

    const entity = await this.dynamoDBClient.getItem<RefundRequestEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!entity) {
      throw new NotFoundException(`Refund request ${refundId} not found`);
    }

    return refundRequestEntityToDto(entity);
  }

  // ---------------------------------------------------------------------------
  // Status transition helpers
  // ---------------------------------------------------------------------------

  private async getExistingEntity(
    client: any,
    tenantId: string,
    schoolId: string,
    refundId: string,
  ): Promise<RefundRequestEntity> {
    const entityKey = EntityKeyBuilder.refundRequest(schoolId, refundId);
    const entity = await this.dynamoDBClient.getItem<RefundRequestEntity>(
      client,
      tenantId,
      entityKey,
    );
    if (!entity) {
      throw new NotFoundException(`Refund request ${refundId} not found`);
    }
    return entity;
  }

  private transition(
    context: RequestContext,
    schoolId: string,
    existing: RefundRequestEntity,
    targetStatus: Extract<RefundStatus, 'approved' | 'rejected' | 'processing' | 'completed' | 'withdrawn' | 'closed'>,
    extraFields: Record<string, any>,
    reason?: string,
  ) {
    this.validateTransition(existing.status, targetStatus);

    const now = new Date().toISOString();
    const entityKey = EntityKeyBuilder.refundRequest(schoolId, existing.refundId);
    const setParts = ['#s = :newStatus', 'updatedAt = :now', 'updatedBy = :userId', 'gsi1sk = :gsi1sk', '#v = #v + :one'];
    const exprValues: Record<string, any> = {
      ':newStatus': targetStatus,
      ':now': now,
      ':userId': context.userId,
      ':gsi1sk': `REFUND#${targetStatus}#${existing.requestedAt}`,
      ':currentVersion': existing.version,
      ':expectedStatus': existing.status,
      ':one': 1,
    };
    const exprNames: Record<string, string> = { '#s': 'status', '#v': 'version' };

    for (const [key, value] of Object.entries(extraFields)) {
      setParts.push(`#f_${key} = :f_${key}`);
      exprNames[`#f_${key}`] = key;
      exprValues[`:f_${key}`] = value;
    }

    const auditPut = buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
      action: `refund_request.${targetStatus}` as const,
      subjectType: 'REFUND_REQUEST',
      subjectId: existing.refundId,
      schoolId,
      studentId: existing.studentId,
      reason,
      amount: existing.amount,
      refs: { paymentId: existing.paymentId, invoiceId: existing.invoiceId },
      before: { status: existing.status },
      after: { status: targetStatus },
    }, context);

    return {
      now,
      entityKey,
      update: `SET ${setParts.join(', ')}`,
      values: exprValues,
      names: exprNames,
      condition: '#v = :currentVersion AND #s = :expectedStatus',
      auditPut,
    };
  }

  private async applyTransition(
    client: any,
    context: RequestContext,
    schoolId: string,
    existing: RefundRequestEntity,
    targetStatus: Extract<RefundStatus, 'approved' | 'rejected' | 'processing' | 'completed' | 'withdrawn' | 'closed'>,
    extraFields: Record<string, any> = {},
    reason?: string,
    alsoWrite: TransactItem[] = [],
  ): Promise<RefundRequest> {
    const t = this.transition(context, schoolId, existing, targetStatus, extraFields, reason);
    const updated = await this.dynamoDBClient.updateItemWithAudit<RefundRequestEntity>(
      client,
      context.tenantId,
      t.entityKey,
      t.update,
      t.values,
      t.condition,
      t.names,
      t.auditPut,
      alsoWrite,
    );

    return refundRequestEntityToDto(updated);
  }

  // ---------------------------------------------------------------------------
  // Workflow transitions
  // ---------------------------------------------------------------------------

  async approve(
    schoolId: string,
    refundId: string,
    context: RequestContext,
    notes?: string,
  ): Promise<RefundRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);
    const standing = await this.standing(schoolId, context);
    if (standing) assertMayDecide(standing, 'refund', existing.requestedBy, context, 'approve');
    const own = existing.requestedBy === context.userId;
    if (own && context.role !== 'TenantAdmin') {
      throw new ForbiddenException({
        code: FinanceErrors.SELF_APPROVAL,
        message: 'You asked for this refund, so another finance user must approve it.',
        params: { refundRequestId: refundId, conflict: 'requester' },
      });
    }

    if (own) context.noSecondPerson = true;

    const extraFields: Record<string, any> = {
      approvedBy: context.userId,
      approvedAt: new Date().toISOString(),
    };
    if (notes) {
      extraFields.approvalNotes = notes;
    }

    const result = await this.applyTransition(client, context, schoolId, existing, 'approved', extraFields, notes);

    this.auditLogger.log(
      AuditAction.REFUND_APPROVED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: refundId },
      { schoolId, notes },
    );

    return result;
  }

  async reject(
    schoolId: string,
    refundId: string,
    reason: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);
    const standing = await this.standing(schoolId, context);
    if (standing) assertMayDecide(standing, 'refund', existing.requestedBy, context, 'decline');

    const result = await this.applyTransition(client, context, schoolId, existing, 'rejected', {
      rejectedReason: reason,
    }, reason);

    this.auditLogger.log(
      AuditAction.REFUND_REJECTED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: refundId },
      { schoolId, reason },
    );

    return result;
  }

  /** #2357 — the person who asked takes back a request that still waits. */
  async withdraw(
    schoolId: string,
    refundId: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);
    if (existing.requestedBy !== context.userId) {
      throw new ForbiddenException({
        code: FinanceErrors.MONEY_REQUEST_NOT_REQUESTER,
        message: 'Only the person who asked for this refund can withdraw it.',
        params: { refundRequestId: refundId },
      });
    }
    return this.applyTransition(client, context, schoolId, existing, 'withdrawn', { withdrawnAt: new Date().toISOString() });
  }

  /**
   * #655 — ends an approved request that is not to be paid, for good: nothing
   * moves, and the reason and who closed it stay on the request and its history.
   */
  async close(
    schoolId: string,
    refundId: string,
    reason: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);
    assertMayDecide(await moneyStanding(this.identityClient, schoolId, context), 'refund', existing.requestedBy, context, 'decline');
    this.validateTransition(existing.status, 'closed');
    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, existing.paymentId),
      { consistentRead: true },
    );
    const madeFor = await this.madeForRequest(client, schoolId, refundId, context);
    const paid = sumMoney(payment?.refunds ?? [], r => (r.status === 'completed' && madeFor(r) ? r.amount : 0));
    if (cmpMoney(paid, existing.amount) >= 0) {
      throw new ConflictException({
        code: FinanceErrors.REFUND_REQUEST_ALREADY_PAID,
        message: 'The money for this request has already been returned. Complete it instead.',
        params: { refundRequestId: refundId },
      });
    }

    const result = await this.applyTransition(client, context, schoolId, existing, 'closed', {
      closedBy: context.userId,
      closedAt: new Date().toISOString(),
      closedReason: reason,
    }, reason);

    this.auditLogger.log(
      AuditAction.REFUND_REJECTED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: refundId },
      { schoolId, reason, closed: true },
    );

    return result;
  }

  /** A vice principal never pays out money (#2357, while finMoneyApprovals is on). */
  private async assertMayPayOut(schoolId: string, context: RequestContext): Promise<void> {
    const standing = await this.standing(schoolId, context);
    if (standing && standing !== 'principal' && standing !== 'asker') assertMayAsk(standing, 'refund');
  }

  async process(
    schoolId: string,
    refundId: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    await this.assertMayPayOut(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);

    return this.applyTransition(client, context, schoolId, existing, 'processing');
  }

  /** What open requests (not yet completed, rejected or failed) on this payment have claimed, in all and per bill. */
  private async openOnPayment(
    schoolId: string,
    paymentId: string,
    context: RequestContext,
  ): Promise<{ total: number; byInvoice: Map<string, number> }> {
    const open = new Set(['pending_approval', 'approved', 'processing']);
    let total = 0;
    const byInvoice = new Map<string, number>();
    let cursor: string | undefined;
    do {
      const page = await this.list(schoolId, context, { limit: 200, cursor });
      for (const r of page.items) {
        if (r.paymentId !== paymentId || !open.has(r.status)) continue;
        total = addMoney(total, r.amount);
        for (const b of r.bills ?? [{ invoiceId: r.invoiceId, amount: r.amount }]) {
          byInvoice.set(b.invoiceId, addMoney(byInvoice.get(b.invoiceId) ?? 0, b.amount));
        }
      }
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return { total, byInvoice };
  }

  /** What other completed requests on this payment have already claimed of its refunds. */
  private async completedAmountOnPayment(
    schoolId: string,
    paymentId: string,
    exceptRefundId: string,
    context: RequestContext,
  ): Promise<number> {
    let claimed = 0;
    let cursor: string | undefined;
    do {
      const page = await this.list(schoolId, context, { status: 'completed', limit: 200, cursor });
      for (const r of page.items) {
        if (r.paymentId === paymentId && r.id !== exceptRefundId) claimed = addMoney(claimed, r.amount);
      }
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return claimed;
  }

  /** One stable idempotency key per request, so completing twice refunds once. */
  private refundKeyFor(refundId: string): string {
    const h = createHash('sha256').update(`refund-request:${refundId}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

  /**
   * Closes a request by returning the money. The refund is made on the payment
   * itself (`PaymentsService.refund`), which reverses the payment, its invoice
   * and the ledger, and closes the request, in one transaction. A refund already
   * made for the request (while money rules are off, one made by hand too) is
   * only recorded.
   */
  async complete(
    schoolId: string,
    refundId: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    await this.assertMayPayOut(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);
    this.validateTransition(existing.status, 'completed');

    const payment = await this.dynamoDBClient.getItem<PaymentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.payment(schoolId, existing.paymentId),
    );
    if (!payment) {
      throw new NotFoundException({
        code: FinanceErrors.PAYMENT_NOT_FOUND,
        message: `Payment ${existing.paymentId} not found`,
      });
    }

    // #536: the requests closed against this payment are counted on the
    // payment row itself and moved in the same transaction that closes this
    // one, conditioned on the count read here. Two requests completed at the
    // same moment cannot both be closed by one refund: the second fails the
    // condition and is refused with a retry. A payment written before the
    // count existed is counted from the closed requests once.
    const counted = typeof payment.refundRequestsClosedPaisa === 'number';
    const alreadyClosed = counted
      ? fromPaisa(payment.refundRequestsClosedPaisa as number)
      : await this.completedAmountOnPayment(schoolId, existing.paymentId, refundId, context);
    const closedPaisa = toPaisa(addMoney(alreadyClosed, existing.amount));
    // #655 — while money rules are on, only a refund made for this request
    // counts toward it. Otherwise (#1879) a refund the operator made by hand
    // does too, less what other requests on the payment have already claimed.
    const tiedOnly = await moneyRulesOn(context);
    const madeFor = tiedOnly ? await this.madeForRequest(client, schoolId, refundId, context) : undefined;
    const refundedFor = (refunds: PaymentEntity['refunds'] | Payment['refunds']) =>
      tiedOnly
        ? sumMoney(refunds ?? [], r => (r.status === 'completed' && madeFor!(r) ? r.amount : 0))
        : subMoney(sumMoney(refunds ?? [], r => (r.status === 'completed' ? r.amount : 0)), alreadyClosed);

    let refunded = refundedFor(payment.refunds);
    if (cmpMoney(refunded, existing.amount) < 0) {
      // #1879: completing makes the refund itself, so the operator does not have
      // to know to refund the payment first. The refund, the request's close and
      // the payment's claim are one transaction; a retry posts once because the
      // key is fixed.
      const shortfall = subMoney(existing.amount, refunded);
      if (tiedOnly) this.assertNotAlreadyPaid(payment, existing, alreadyClosed, madeFor!);
      const done = this.transition(context, schoolId, existing, 'completed', { processedAt: new Date().toISOString() });
      const after = await this.paymentsService.refund(
        schoolId,
        existing.paymentId,
        {
          amount: shortfall,
          reason: `Refund request ${refundId}: ${existing.reason}`.slice(0, 500),
          idempotencyKey: this.refundKeyFor(refundId),
        },
        context,
        {
          ...(existing.bills && cmpMoney(shortfall, existing.amount) === 0 ? { invoiceLegs: existing.bills } : {}),
          closes: {
            refundRequestId: refundId,
            closedPaisa,
            ...(counted ? { closedBeforePaisa: payment.refundRequestsClosedPaisa as number } : {}),
            writes: [
              {
                Update: {
                  TableName: this.dynamoDBClient.getTableName(),
                  Key: { tenantId: context.tenantId, entityKey: done.entityKey },
                  UpdateExpression: done.update,
                  ExpressionAttributeValues: done.values,
                  ExpressionAttributeNames: done.names,
                  ConditionExpression: done.condition,
                },
              },
              done.auditPut,
            ],
          },
        },
      );
      const closed = await this.dynamoDBClient.getItem<RefundRequestEntity>(client, context.tenantId, done.entityKey, { consistentRead: true });
      if (closed?.status === 'completed') {
        this.logCompleted(context, schoolId, existing);
        return refundRequestEntityToDto(closed);
      }
      // A replayed refund writes nothing, so the request is still open here.
      refunded = refundedFor(after.refunds);
    }
    if (cmpMoney(refunded, existing.amount) < 0) {
      throw new BadRequestException({
        code: FinanceErrors.REFUND_REQUEST_PAYMENT_NOT_REFUNDED,
        message:
          `This request is for ${existing.amount}, and ${refunded} has been refunded on the payment.`,
        params: { requested: existing.amount, refunded },
      });
    }

    const claimOnPayment: TransactItem = {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.payment(schoolId, existing.paymentId) },
        UpdateExpression: 'SET refundRequestsClosedPaisa = :closed',
        ConditionExpression: counted
          ? 'attribute_exists(entityKey) AND refundRequestsClosedPaisa = :before'
          : 'attribute_exists(entityKey) AND attribute_not_exists(refundRequestsClosedPaisa)',
        ExpressionAttributeValues: {
          ':closed': closedPaisa,
          ...(counted ? { ':before': payment.refundRequestsClosedPaisa } : {}),
        },
      },
    };

    const result = await this.applyTransition(client, context, schoolId, existing, 'completed', {
      processedAt: new Date().toISOString(),
    }, undefined, [claimOnPayment]);

    this.logCompleted(context, schoolId, existing);

    return result;
  }

  /**
   * #655 — a refund made since the request was raised that names no request and
   * that no closed request claimed may be this request's money already returned
   * (made before refunds named one, or by hand). Paying again cannot be undone,
   * so completing stops here.
   */
  private assertNotAlreadyPaid(
    payment: PaymentEntity,
    request: RefundRequestEntity,
    alreadyClosed: number,
    madeFor: (r: { id: string; refundRequestId?: string }) => boolean,
  ): void {
    const done = (payment.refunds ?? []).filter(r => r.status === 'completed');
    const unclaimed = subMoney(subMoney(sumMoney(done, r => r.amount), alreadyClosed), sumMoney(done.filter(madeFor), r => r.amount));
    const since = sumMoney(
      done.filter(r => !r.refundRequestId && !madeFor(r) && r.createdAt >= request.requestedAt),
      r => r.amount,
    );
    const untied = cmpMoney(since, unclaimed) < 0 ? since : unclaimed;
    if (cmpMoney(untied, 0) <= 0) return;
    throw new ConflictException({
      code: FinanceErrors.REFUND_REQUEST_UNTIED_REFUND,
      message: `${untied} was refunded on this payment after the request was raised, and not for it. Completing would return the money twice. If it was this request's money, close the request.`,
      params: { refundRequestId: request.refundId, untied },
    });
  }

  private logCompleted(context: RequestContext, schoolId: string, request: RefundRequestEntity): void {
    this.auditLogger.log(
      AuditAction.REFUND_COMPLETED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: request.refundId },
      { schoolId, amount: request.amount, paymentId: request.paymentId },
    );
  }

  /** #655 — a refund made for this request: it names it, or it is the one completing made before refunds named one. */
  private async madeForRequest(client: any, schoolId: string, refundId: string, context: RequestContext) {
    const sentinel = await this.dynamoDBClient.getItem<RefundIdempotencySentinel>(
      client,
      context.tenantId,
      EntityKeyBuilder.refundIdempotency(schoolId, this.refundKeyFor(refundId)),
    );
    return (r: { id: string; refundRequestId?: string }) => r.refundRequestId === refundId || r.id === sentinel?.refundId;
  }
}
