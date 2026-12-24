import { createHash } from 'crypto';
import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { RefundRequestEntity, RefundStatus, createRefundRequestEntity } from '../common/entities/refund-request.entity';
import { PaymentEntity, PaymentApplication } from '../common/entities/payment.entity';
import { addMoney, cmpMoney, fromPaisa, subMoney, sumMoney, toPaisa } from '../common/utils/money';
import type { TransactItem } from '../common/services/dynamodb-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import { refundWouldStrandMoney } from '../payments/payment-shape';
import { PaymentsService } from '../payments/payments.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { assertMayAsk, assertMayDecide, moneyRulesOn, moneyStanding } from '../common/utils/money-approval';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { refundRequestEntityToDto } from '../common/mappers/refund-request.mapper';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { AuditLoggerService, AuditAction } from '@app/logger';
import type { RefundRequest, CreateRefundRequestDto } from '@aibrains/shared-types';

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
      approved: ['processing'],
      processing: ['completed'],
      completed: [],
      rejected: [],
      withdrawn: [],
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
    if (standing) assertMayAsk(standing, 'refund');
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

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
    if (dto.amount > payment.amount) {
      throw new BadRequestException(
        `Refund amount (${dto.amount}) exceeds payment amount (${payment.amount})`,
      );
    }
    // #1879: a request is capped by what the payment can still give back:
    // its amount, less refunds already made, less requests still in flight.
    const refundedAlready = sumMoney(payment.refunds ?? [], r => (r.status === 'completed' ? r.amount : 0));
    const inFlight = await this.openAmountOnPayment(schoolId, dto.paymentId, context);
    const refundable = subMoney(subMoney(payment.amount, refundedAlready), inFlight);
    if (cmpMoney(dto.amount, refundable) > 0) {
      throw new BadRequestException({
        code: FinanceErrors.REFUND_REQUEST_EXCEEDS_REFUNDABLE,
        message:
          `Only ${Math.max(refundable, 0)} of this payment can still be refunded `
          + `(${refundedAlready} already refunded, ${inFlight} in other open requests). Requested ${dto.amount}.`,
        params: { requested: dto.amount, refundable: Math.max(refundable, 0), refundedAlready, inFlight },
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

    // EPIC-FB FB-4.5 — a multi-target family payment has studentId=null;
    // the refund request still names ONE invoice (dto.invoiceId), so
    // resolve the student from that invoice instead.
    let studentId = payment.studentId;
    if (!studentId) {
      // Review NOTE-B — dto.invoiceId drives the studentId attribution
      // (and the downstream credit note), so it must actually be one of
      // THIS payment's settled targets; otherwise a typo'd invoiceId
      // silently mis-attributes the refund to an unrelated student.
      const targetInvoiceIds =
        payment.applicationInvoiceIds ??
        (payment.applications ?? [])
          .filter(
            (a): a is Extract<PaymentApplication, { targetType: 'invoice' }> =>
              a.targetType === 'invoice',
          )
          .map((a) => a.invoiceId);
      if (!targetInvoiceIds.includes(dto.invoiceId)) {
        throw new BadRequestException({
          code: FinanceErrors.INVALID_REFUND_TARGET,
          message:
            `Invoice ${dto.invoiceId} is not a target of payment ${dto.paymentId}; ` +
            "the refund must name one of the payment's settled invoices.",
          paymentId: dto.paymentId,
          invoiceId: dto.invoiceId,
        });
      }

      const invoice = await this.dynamoDBClient.getItem<{ studentId: string }>(
        client,
        context.tenantId,
        EntityKeyBuilder.invoice(schoolId, dto.invoiceId),
      );
      if (!invoice) {
        throw new NotFoundException(`Invoice ${dto.invoiceId} not found`);
      }
      studentId = invoice.studentId;
    }

    const entity = createRefundRequestEntity(
      context.tenantId,
      schoolId,
      {
        paymentId: dto.paymentId,
        invoiceId: dto.invoiceId,
        studentId,
        amount: dto.amount,
        currency: payment.currency,
        reason: dto.reason,
      },
      context.userId,
    );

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
        amount: dto.amount,
        refs: { paymentId: dto.paymentId, invoiceId: dto.invoiceId },
        after: { status: entity.status },
      }, context),
    );

    this.auditLogger.log(
      AuditAction.REFUND_REQUESTED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: entity.refundId },
      { schoolId, paymentId: dto.paymentId, amount: dto.amount, reason: dto.reason },
    );

    return refundRequestEntityToDto(entity);
  }

  async list(
    schoolId: string,
    context: RequestContext,
    options: { status?: string; limit?: number; cursor?: string } = {},
  ): Promise<{ items: RefundRequest[]; lastEvaluatedKey?: string; hasMore: boolean }> {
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

    const result = await this.dynamoDBClient.queryGSI<RefundRequestEntity>(
      client,
      'GSI1',
      gsi1pk,
      'REFUND',
      'begins_with',
      filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      Object.keys(filterValues).length > 0 ? filterValues : undefined,
      filterExprNames,
      options.limit || 50,
      true,
      decodeCursor(options.cursor),
    );

    return {
      items: result.items.map(refundRequestEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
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

  private async applyTransition(
    client: any,
    context: RequestContext,
    schoolId: string,
    existing: RefundRequestEntity,
    targetStatus: Extract<RefundStatus, 'approved' | 'rejected' | 'processing' | 'completed' | 'withdrawn'>,
    extraFields: Record<string, any> = {},
    reason?: string,
    alsoWrite: TransactItem[] = [],
  ): Promise<RefundRequest> {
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

    const updated = await this.dynamoDBClient.updateItemWithAudit<RefundRequestEntity>(
      client,
      context.tenantId,
      entityKey,
      `SET ${setParts.join(', ')}`,
      exprValues,
      '#v = :currentVersion AND #s = :expectedStatus',
      exprNames,
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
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
      }, context),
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
    if (existing.requestedBy === context.userId) {
      throw new ForbiddenException({
        code: FinanceErrors.SELF_APPROVAL,
        message: 'You asked for this refund, so another finance user must approve it.',
        params: { refundRequestId: refundId, conflict: 'requester' },
      });
    }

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

  /** What open requests (not yet completed, rejected or failed) on this payment have claimed. */
  private async openAmountOnPayment(schoolId: string, paymentId: string, context: RequestContext): Promise<number> {
    const open = new Set(['pending_approval', 'approved', 'processing']);
    let claimed = 0;
    let cursor: string | undefined;
    do {
      const page = await this.list(schoolId, context, { limit: 200, cursor });
      for (const r of page.items) {
        if (r.paymentId === paymentId && open.has(r.status)) claimed = addMoney(claimed, r.amount);
      }
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return claimed;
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
   * and the ledger in one transaction; if the operator already made that
   * refund by hand, completing only records it. Refuses when the payment's
   * completed refunds still do not cover the request.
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
    let refundedOnPayment = sumMoney(payment.refunds ?? [], r => (r.status === 'completed' ? r.amount : 0));
    let refunded = subMoney(refundedOnPayment, alreadyClosed);
    if (cmpMoney(refunded, existing.amount) < 0) {
      // #1879: completing makes the refund itself, so the operator does not have
      // to know to refund the payment first. Same call, same one transaction
      // (payment, invoice, ledger); a retry posts once because the key is fixed.
      const shortfall = subMoney(existing.amount, refunded);
      const after = await this.paymentsService.refund(
        schoolId,
        existing.paymentId,
        {
          amount: shortfall,
          reason: `Refund request ${refundId}: ${existing.reason}`.slice(0, 500),
          idempotencyKey: this.refundKeyFor(refundId),
        },
        context,
      );
      refundedOnPayment = sumMoney(after.refunds ?? [], r => (r.status === 'completed' ? r.amount : 0));
      refunded = subMoney(refundedOnPayment, alreadyClosed);
    }
    if (cmpMoney(refunded, existing.amount) < 0) {
      throw new BadRequestException({
        code: FinanceErrors.REFUND_REQUEST_PAYMENT_NOT_REFUNDED,
        message:
          `This request is for ${existing.amount}, and ${refunded} has been refunded on the payment.`,
        params: { requested: existing.amount, refunded },
      });
    }

    const closedPaisa = toPaisa(addMoney(alreadyClosed, existing.amount));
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

    this.auditLogger.log(
      AuditAction.REFUND_COMPLETED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: refundId },
      { schoolId, amount: existing.amount, paymentId: existing.paymentId },
    );

    return result;
  }
}
