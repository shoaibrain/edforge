import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { RefundRequestEntity, RefundStatus, createRefundRequestEntity } from '../common/entities/refund-request.entity';
import { PaymentEntity, PaymentApplication } from '../common/entities/payment.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { refundWouldStrandMoney } from '../payments/payment-shape';
import { findClaimableRefund, untaggedCompletedRefunds } from './refund-claim';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import { refundRequestEntityToDto } from '../common/mappers/refund-request.mapper';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { AuditLoggerService, AuditAction } from '@app/logger';
import type { RefundRequest, CreateRefundRequestDto } from '@aibrains/shared-types';

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);
  private readonly auditLogger = new AuditLoggerService('finance-service');

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  // ---------------------------------------------------------------------------
  // Status transition validation
  // ---------------------------------------------------------------------------

  private validateTransition(current: RefundStatus, target: RefundStatus): void {
    const allowed: Record<RefundStatus, RefundStatus[]> = {
      requested: ['pending_approval'],
      pending_approval: ['approved', 'rejected'],
      approved: ['processing'],
      processing: ['completed'],
      completed: [],
      rejected: [],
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
    targetStatus: Extract<RefundStatus, 'approved' | 'rejected' | 'processing' | 'completed'>,
    extraFields: Record<string, any> = {},
    reason?: string,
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

  async process(
    schoolId: string,
    refundId: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);

    return this.applyTransition(client, context, schoolId, existing, 'processing');
  }

  /**
   * Closes a request whose money was returned by a refund made without it.
   *
   * Completing never moves money: the refund is made on the payment itself
   * (`PaymentsService.refund`). A refund made with this request's id
   * completes the request in its own transaction (FIN-7.2). Otherwise this
   * claims ONE untagged completed refund on the payment that covers the
   * request: it tags that refund with the request's id and completes the
   * request in the same transaction, so one refund closes at most one
   * request (#536).
   */
  async complete(
    schoolId: string,
    refundId: string,
    context: RequestContext,
  ): Promise<RefundRequest> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.getExistingEntity(client, context.tenantId, schoolId, refundId);
    if (existing.status !== 'approved' && existing.status !== 'processing') {
      throw new BadRequestException(`Cannot transition from ${existing.status} to completed`);
    }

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

    const claim = findClaimableRefund(payment, existing.amount);
    if (!claim) {
      const unclaimed = untaggedCompletedRefunds(payment).map(({ refund }) => refund.amount);
      const refunded = unclaimed.length ? Math.max(...unclaimed) : 0;
      throw new BadRequestException({
        code: FinanceErrors.REFUND_REQUEST_PAYMENT_NOT_REFUNDED,
        message:
          `This request is for ${existing.amount}, and no refund of at least that amount on the payment `
          + 'is free to close it. Refund the payment first, then complete the request.',
        params: { requested: existing.amount, refunded },
      });
    }

    const now = new Date().toISOString();
    const table = this.dynamoDBClient.getTableName();
    const path = `refunds[${claim.index}]`;
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: payment.tenantId, entityKey: payment.entityKey },
            UpdateExpression: `SET ${path}.refundRequestId = :requestId, updatedAt = :now, #v = #v + :one`,
            ConditionExpression:
              `#v = :paymentVersion AND ${path}.id = :claimedRefundId AND attribute_not_exists(${path}.refundRequestId)`,
            ExpressionAttributeNames: { '#v': 'version' },
            ExpressionAttributeValues: {
              ':requestId': existing.refundId,
              ':now': now,
              ':one': 1,
              ':paymentVersion': payment.version,
              ':claimedRefundId': claim.refund.id,
            },
          },
        },
        {
          Update: {
            TableName: table,
            Key: { tenantId: existing.tenantId, entityKey: existing.entityKey },
            UpdateExpression:
              'SET #s = :completed, processedAt = :now, paymentRefundId = :claimedRefundId, updatedAt = :now, '
              + 'updatedBy = :userId, gsi1sk = :gsi1sk, #v = #v + :one',
            ConditionExpression: '#v = :requestVersion AND #s = :expectedStatus',
            ExpressionAttributeNames: { '#s': 'status', '#v': 'version' },
            ExpressionAttributeValues: {
              ':completed': 'completed',
              ':now': now,
              ':claimedRefundId': claim.refund.id,
              ':userId': context.userId,
              ':gsi1sk': `REFUND#completed#${existing.requestedAt}`,
              ':one': 1,
              ':requestVersion': existing.version,
              ':expectedStatus': existing.status,
            },
          },
        },
        buildAuditPut(table, context.tenantId, {
          action: 'refund_request.completed',
          subjectType: 'REFUND_REQUEST',
          subjectId: existing.refundId,
          schoolId,
          studentId: existing.studentId,
          amount: existing.amount,
          refs: { paymentId: existing.paymentId, invoiceId: existing.invoiceId, refundId: claim.refund.id },
          before: { status: existing.status },
          after: { status: 'completed', claimedRefundAmount: claim.refund.amount },
        }, context),
      ]);
    } catch (err) {
      if ((err as { name?: string })?.name === 'TransactionCanceledException') {
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: 'The payment or the request changed while completing it. Nothing was changed; please retry.',
        });
      }
      throw err;
    }

    this.auditLogger.log(
      AuditAction.REFUND_COMPLETED,
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email, userRole: context.role },
      { type: 'REFUND_REQUEST', id: refundId },
      { schoolId, amount: existing.amount, paymentId: existing.paymentId, paymentRefundId: claim.refund.id },
    );

    return refundRequestEntityToDto({
      ...existing,
      status: 'completed',
      processedAt: now,
      paymentRefundId: claim.refund.id,
      gsi1sk: `REFUND#completed#${existing.requestedAt}`,
      updatedAt: now,
      updatedBy: context.userId,
      version: existing.version + 1,
    });
  }
}
