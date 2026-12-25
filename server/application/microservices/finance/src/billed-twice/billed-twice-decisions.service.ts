import { createHash } from 'crypto';
import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { moneyRulesOn } from '../common/utils/money-approval';
import { MoneyRequestsService } from '../money-requests/money-requests.service';
import { moneyRequestKey, type MoneyRequestEntity } from '../common/entities/money-request.entity';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { FinanceAuditService } from '../common/services/finance-audit.service';
import { EntityKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import {
  BILLED_TWICE_DECISION_PREFIX,
  BilledTwiceDecisionEntity,
  billedTwiceDecisionKey,
  billedTwicePairKey,
  normaliseInvoiceIds,
} from '../common/entities/billed-twice-decision.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import type { BilledTwiceDecisionInput, BilledTwiceDecisionListResponse, BilledTwiceDecisionView } from '@aibrains/shared-types';

/** The most decisions one read returns; past it `truncated` is set. */
export const DECISIONS_READ_CEILING = 2000;

const REFUSED_REQUESTS: ReadonlySet<string> = new Set(['declined', 'withdrawn']);
const DEAD_STATUSES = new Set(['cancelled', 'written_off']);

export function toDecisionView(e: BilledTwiceDecisionEntity): BilledTwiceDecisionView {
  return {
    pairKey: e.pairKey,
    schoolId: e.schoolId,
    studentId: e.studentId,
    feeStructureId: e.feeStructureId,
    invoiceIds: e.invoiceIds,
    decision: e.decision,
    state: e.decision === 'keep_both' ? 'settled' : 'waiting',
    reason: e.reason,
    voidInvoiceId: e.voidInvoiceId ?? null,
    voidRequestId: e.voidRequestId ?? null,
    decidedBy: e.updatedBy,
    decidedByRole: e.decidedByRole ?? null,
    decidedAt: e.updatedAt,
    version: e.version,
  };
}

@Injectable()
export class BilledTwiceDecisionsService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: FinanceAuditService,
    private readonly moneyRequests: MoneyRequestsService,
  ) {}

  async list(schoolId: string, context: RequestContext, studentId?: string): Promise<BilledTwiceDecisionListResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows: BilledTwiceDecisionEntity[] = [];
    let cursor: string | undefined;
    let truncated = false;
    do {
      const page = await this.dynamoDBClient.query<BilledTwiceDecisionEntity>(
        client, context.tenantId, `${BILLED_TWICE_DECISION_PREFIX}${schoolId}#`,
        undefined, undefined, undefined, 500, decodeCursor(cursor),
      );
      rows.push(...page.items);
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
      if (rows.length >= DECISIONS_READ_CEILING && cursor) truncated = true;
    } while (cursor && !truncated);
    const decisions = rows
      .filter((r) => r.entityType === 'BILLED_TWICE_DECISION' && r.schoolId === schoolId && (!studentId || r.studentId === studentId))
      .slice(0, DECISIONS_READ_CEILING);
    const statuses = await this.requestStatuses(client, schoolId, decisions, context);
    const items = decisions.flatMap((d) => {
      const status = d.voidRequestId ? statuses.get(d.voidRequestId) : undefined;
      // #2362 — a refused void leaves the pair as it was, to be decided again.
      if (status && REFUSED_REQUESTS.has(status)) return [];
      const view = toDecisionView(d);
      return [status === 'approved' ? { ...view, state: 'settled' as const } : view];
    });
    return { items, truncated };
  }

  private async requestStatuses(
    client: DynamoDBDocumentClient,
    schoolId: string,
    decisions: BilledTwiceDecisionEntity[],
    context: RequestContext,
  ): Promise<Map<string, MoneyRequestEntity['status']>> {
    const ids = [...new Set(decisions.flatMap((d) => (d.voidRequestId ? [d.voidRequestId] : [])))];
    const requests = await this.dynamoDBClient.batchGetItems<MoneyRequestEntity>(
      client,
      ids.map((id) => ({ tenantId: context.tenantId, entityKey: moneyRequestKey(schoolId, id) })),
    );
    return new Map(requests.map((r) => [r.requestId, r.status]));
  }

  async decide(schoolId: string, dto: BilledTwiceDecisionInput, context: RequestContext): Promise<BilledTwiceDecisionView> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const invoiceIds = normaliseInvoiceIds(dto.invoiceIds);
    const invoices = await Promise.all(
      invoiceIds.map((invoiceId) =>
        this.dynamoDBClient.getItem<InvoiceEntity>(client, context.tenantId, EntityKeyBuilder.invoice(schoolId, invoiceId)),
      ),
    );
    invoices.forEach((invoice, i) => {
      if (!invoice || invoice.schoolId !== schoolId) {
        throw new NotFoundException({ code: FinanceErrors.INVOICE_NOT_FOUND, message: `Invoice ${invoiceIds[i]} not found` });
      }
      const why =
        invoice.studentId !== dto.studentId ? 'is for another student'
        : DEAD_STATUSES.has(invoice.status) ? `is ${invoice.status.replace('_', ' ')}`
        : !(invoice.lineItems ?? []).some((l) => l.feeStructureId === dto.feeStructureId) ? 'does not carry that fee'
        : null;
      if (why) {
        throw new UnprocessableEntityException({
          code: FinanceErrors.BILLED_TWICE_NOT_A_PAIR,
          message: `Invoice ${invoice.invoiceNumber ?? invoiceIds[i]} ${why}.`,
        });
      }
    });

    const pairKey = billedTwicePairKey(dto.studentId, dto.feeStructureId, invoiceIds);
    const entityKey = billedTwiceDecisionKey(schoolId, pairKey);
    const existing = await this.dynamoDBClient.getItem<BilledTwiceDecisionEntity>(client, context.tenantId, entityKey, { consistentRead: true });
    const voidInvoiceId = dto.decision === 'void_requested' ? dto.voidInvoiceId : undefined;
    const toVoid = voidInvoiceId ? invoices[invoiceIds.indexOf(voidInvoiceId)] : undefined;
    const rulesOn = await moneyRulesOn(context);
    if (rulesOn) await this.assertNoOtherVoidWaiting(schoolId, invoiceIds, voidInvoiceId, context);
    // A draft is cancelled directly, with no request to the principal.
    const needsRequest = rulesOn && !!toVoid && toVoid.status !== 'draft';
    if (existing && existing.decision === dto.decision && existing.reason === dto.reason && existing.voidInvoiceId === voidInvoiceId) {
      const status = (await this.requestStatuses(client, schoolId, [existing], context)).get(existing.voidRequestId ?? '');
      const refused = !!status && REFUSED_REQUESTS.has(status);
      if (!refused && !(needsRequest && !existing.voidRequestId)) return toDecisionView(existing);
    }
    const voidRequestId = needsRequest
      ? await this.voidRequestFor(schoolId, voidInvoiceId!, dto.reason, `${pairKey}:${voidInvoiceId}:${existing?.version ?? 0}:${dto.reason}`, context)
      : null;

    const now = new Date().toISOString();
    const entity: BilledTwiceDecisionEntity = {
      tenantId: context.tenantId,
      entityKey,
      entityType: 'BILLED_TWICE_DECISION',
      pairKey,
      schoolId,
      studentId: dto.studentId,
      feeStructureId: dto.feeStructureId,
      invoiceIds,
      decision: dto.decision,
      reason: dto.reason,
      ...(voidInvoiceId ? { voidInvoiceId } : {}),
      voidRequestId,
      ...(context.schoolRole ? { decidedByRole: context.schoolRole } : {}),
      createdAt: existing?.createdAt ?? now,
      createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (existing?.version ?? 0) + 1,
    };
    const auditPut = this.audit.buildAuditEventTransactItem(
      dto.decision === 'keep_both' ? 'finance.billed_twice.kept_both' : 'finance.billed_twice.void_requested',
      {
        schoolId,
        studentId: dto.studentId,
        invoiceId: voidInvoiceId,
        metadata: {
          pairKey,
          feeStructureId: dto.feeStructureId,
          invoiceIds,
          reason: dto.reason,
          ...(voidRequestId ? { voidRequestId } : {}),
          previousDecision: existing?.decision ?? null,
          version: entity.version,
        },
      },
      context,
    );
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Put: {
            TableName: this.dynamoDBClient.getTableName(),
            Item: entity as unknown as Record<string, unknown>,
            ...(existing
              ? { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': existing.version } }
              : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
          },
        },
        auditPut,
      ]);
    } catch (error) {
      const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (cancelled?.name === 'TransactionCanceledException' && cancelled.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException('Another request changed this decision at the same moment. Reload and try again.');
      }
      throw error;
    }
    return toDecisionView(entity);
  }

  /** A void still waiting for either bill must be declined or withdrawn before the pair is decided another way. */
  private async assertNoOtherVoidWaiting(schoolId: string, invoiceIds: string[], voidInvoiceId: string | undefined, context: RequestContext): Promise<void> {
    const waiting = (await this.moneyRequests.openVoidRequests(schoolId, invoiceIds, context)).find((r) => r.targetId !== voidInvoiceId);
    if (waiting) {
      throw new ConflictException({
        code: FinanceErrors.BILLED_TWICE_REQUEST_WAITING,
        message: 'A request to void one of these bills is waiting for the principal. Decline or withdraw it first.',
        params: { requestId: waiting.requestId },
      });
    }
  }

  /** #2362 — the request the principal decides; one already waiting for the bill is linked rather than doubled. */
  private async voidRequestFor(schoolId: string, invoiceId: string, reason: string, seed: string, context: RequestContext): Promise<string> {
    const h = createHash('sha256').update(`billed-twice-void:${seed}`).digest('hex');
    const idempotencyKey = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    try {
      const request = await this.moneyRequests.create(schoolId, { kind: 'invoice_void', invoiceId, reason, idempotencyKey }, context);
      // A replay can hand back a request the principal has since refused.
      if (REFUSED_REQUESTS.has(request.status)) return this.voidRequestFor(schoolId, invoiceId, reason, `${seed}:${request.id}`, context);
      return request.id;
    } catch (err) {
      const open = (err as ConflictException).getResponse?.() as { code?: string; params?: { requestId?: string } } | undefined;
      if (open?.code === FinanceErrors.MONEY_REQUEST_ALREADY_OPEN && open.params?.requestId) return open.params.requestId;
      throw err;
    }
  }
}
