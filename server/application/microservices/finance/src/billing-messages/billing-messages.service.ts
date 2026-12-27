import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { schoolDayOfStored } from '../common/utils/school-days';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { toPaisa } from '../common/utils/money';
import { BillingMessagesClient, type BillingReach } from './billing-messages.client';
import {
  best, billingMessageId, billingMessageKey, peopleStatus,
  type BillingDocumentKind, type BillingMessageRecipient, type DeliveryState, type PersonStatus, type SendDelivery,
} from './billing-message-state';

export type BillingSendStatus = 'sent' | 'already_sent' | 'not_found' | 'not_sendable' | 'not_delivered';
export type NotSendableReason = 'draft' | 'cancelled' | 'written_off' | 'paid' | 'not_completed' | 'no_receipt' | 'family_payment';

export interface BillingSendResult {
  kind: BillingDocumentKind;
  id: string;
  status: BillingSendStatus;
  messageId?: string;
  sentAt?: string;
  sentBy?: string;
  reach?: BillingReach;
  reason?: NotSendableReason | 'messaging_off' | 'no_family' | 'messaging_unavailable';
}

export interface BillingMessageEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'BILLING_MSG';
  schoolId: string;
  kind: BillingDocumentKind;
  documentId: string;
  studentId: string;
  messageId: string;
  sentAt: string;
  sentBy: string;
  /** The figures the family's message carries, from the ledger. Messaging reads them from here. */
  number: string;
  amountPaisa: number;
  currency?: string;
  dueDate?: string;
  paidOn?: string;
  /** Written `pending` before messaging is asked; a record without it predates this field and was queued. */
  delivery?: 'pending' | 'queued' | 'not_delivered';
  reason?: 'messaging_off' | 'no_family' | 'messaging_unavailable';
  sendIds?: string[];
  recipients?: BillingMessageRecipient[];
  reach?: BillingReach;
  createdAt: string;
  updatedAt: string;
}

/** What messaging may put in the family's message: the recorded figures, never the caller's. */
export interface BillingMessageForDelivery {
  messageId: string;
  kind: BillingDocumentKind;
  documentId: string;
  studentId: string;
  number: string;
  amountPaisa: number;
  currency?: string;
  dueDate?: string;
  paidOn?: string;
}

export interface BillingMessageStatus {
  messageId: string;
  sentAt: string;
  sentBy: string;
  state: DeliveryState;
  at: string;
  people: PersonStatus[];
}

export interface BillingDocumentStatus {
  kind: BillingDocumentKind;
  id: string;
  state: DeliveryState;
  at?: string;
  deliveryKnown: boolean;
  messages: BillingMessageStatus[];
}

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;
interface Figures { studentId: string; number: string; amountPaisa: number; currency?: string; dueDate?: string; paidAt?: string }

/** updateItem turns a failed condition into a ConflictException; putItem passes the SDK error through. */
const isConditionFailure = (err: unknown) => err instanceof ConflictException || (err as { name?: string } | null)?.name === 'ConditionalCheckFailedException';
const queued = (r: BillingMessageEntity) => r.delivery === undefined || r.delivery === 'queued';
const CURRENCY_RE = /^[A-Z]{3}$/;

/**
 * #2360 — the message that carries an invoice or a receipt to the family,
 * sent on request (Send receipt, Send invoice), and what became of it.
 * Finance records the send with its ledger figures first, then asks
 * academics messaging to deliver it by id; messaging reads the figures back
 * from that record (`forDelivery`), so no figure comes from a request. The
 * record names the academics sends; their state is read from the delivery
 * spine each time, never stored here, so it is only ever what was recorded.
 * There is no email channel yet, so nothing can read `bounced`.
 */
/**
 * Who may send an invoice or receipt message, by the school role
 * FinanceStaffGuard admitted (request.financeSchoolRole, carried as
 * context.schoolRole). A message about money is a money job, and the vice
 * principal never acts on money (RULES 9); the vice principal may still read
 * delivery status.
 */
export const BILLING_MESSAGE_SENDER_ROLES: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'Accountant']);

function assertSender(context: RequestContext): void {
  if (!BILLING_MESSAGE_SENDER_ROLES.has(context.schoolRole ?? '')) {
    throw new ForbiddenException({ code: 'BILLING_MESSAGE_NOT_ALLOWED', message: 'Only the principal, an accountant or an admin can send an invoice or receipt message' });
  }
}

@Injectable()
export class BillingMessagesService {
  private readonly logger = new Logger(BillingMessagesService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly messaging: BillingMessagesClient,
  ) {}

  async send(schoolId: string, items: Array<{ kind: BillingDocumentKind; id: string }>, idempotencyKey: string, context: RequestContext, now: Date = new Date()): Promise<{ results: BillingSendResult[] }> {
    assertSender(context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const seen = new Set<string>();
    const results: BillingSendResult[] = [];
    let timeZone: string | null | undefined;
    for (const item of items) {
      if (seen.has(`${item.kind}#${item.id}`)) continue;
      seen.add(`${item.kind}#${item.id}`);
      if (item.kind === 'receipt' && timeZone === undefined) timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
      results.push(await this.sendOne(client, schoolId, item.kind, item.id, idempotencyKey, timeZone ?? null, context, now));
    }
    return { results };
  }

  /**
   * The figures messaging puts in the message, read from the recorded send
   * (taken from the ledger). Only a send still waiting for delivery is
   * answered, so nothing a client sends can change a figure.
   */
  async forDelivery(schoolId: string, kind: BillingDocumentKind, documentId: string, messageId: string, context: RequestContext): Promise<BillingMessageForDelivery> {
    assertSender(context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const r = await this.dynamoDBClient.getItem<BillingMessageEntity>(client, context.tenantId, billingMessageKey(schoolId, kind, documentId, messageId), { consistentRead: true });
    if (!r || r.entityType !== 'BILLING_MSG' || r.schoolId !== schoolId || r.delivery !== 'pending') {
      throw new NotFoundException({ code: 'BILLING_MESSAGE_NOT_FOUND', message: 'No invoice or receipt message waiting to be sent' });
    }
    return {
      messageId: r.messageId, kind: r.kind, documentId: r.documentId, studentId: r.studentId, number: r.number, amountPaisa: r.amountPaisa,
      ...(r.currency ? { currency: r.currency } : {}), ...(r.dueDate ? { dueDate: r.dueDate } : {}), ...(r.paidOn ? { paidOn: r.paidOn } : {}),
    };
  }

  private async sendOne(client: Client, schoolId: string, kind: BillingDocumentKind, id: string, idempotencyKey: string, timeZone: string | null, context: RequestContext, now: Date): Promise<BillingSendResult> {
    const { tenantId } = context;
    const messageId = billingMessageId(tenantId, schoolId, kind, id, idempotencyKey);
    const key = billingMessageKey(schoolId, kind, id, messageId);
    const existing = await this.dynamoDBClient.getItem<BillingMessageEntity>(client, tenantId, key, { consistentRead: true });
    if (existing && queued(existing)) return recorded(existing, 'already_sent');
    if (existing?.delivery === 'pending') return this.deliver(client, existing, context);

    const figures = await this.figures(client, tenantId, schoolId, kind, id);
    if ('status' in figures) return { kind, id, ...figures };

    // The record comes first: messaging reads the figures from it, never from a request.
    const sentAt = now.toISOString();
    const record: BillingMessageEntity = {
      tenantId, entityKey: key, entityType: 'BILLING_MSG', schoolId, kind, documentId: id, studentId: figures.studentId, messageId,
      sentAt, sentBy: context.userId, number: figures.number, amountPaisa: figures.amountPaisa,
      ...(figures.currency ? { currency: figures.currency } : {}),
      ...(figures.dueDate ? { dueDate: figures.dueDate } : {}),
      ...(figures.paidAt ? { paidOn: schoolDayOfStored(figures.paidAt, timeZone) } : {}),
      delivery: 'pending', createdAt: sentAt, updatedAt: sentAt,
    };
    try {
      // A send messaging did not take may be tried again with the same key, from the ledger as it is now.
      if (existing) await this.retake(client, record);
      else await this.dynamoDBClient.putItem(client, record, 'attribute_not_exists(entityKey)');
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      const first = await this.dynamoDBClient.getItem<BillingMessageEntity>(client, tenantId, key, { consistentRead: true });
      if (!first) throw err;
      if (first.delivery === 'pending') return this.deliver(client, first, context);
      return queued(first) ? recorded(first, 'already_sent') : { kind, id, status: 'not_delivered', ...(first.reason ? { reason: first.reason } : {}) };
    }
    return this.deliver(client, record, context);
  }

  /** Puts a send messaging did not take back to pending with today's figures. */
  private async retake(client: Client, r: BillingMessageEntity): Promise<void> {
    const fields = { studentId: r.studentId, sentAt: r.sentAt, sentBy: r.sentBy, number: r.number, amountPaisa: r.amountPaisa, currency: r.currency, dueDate: r.dueDate, paidOn: r.paidOn, delivery: r.delivery, updatedAt: r.updatedAt };
    const set = Object.entries(fields).filter(([, v]) => v !== undefined);
    const removed = ['reason', ...Object.entries(fields).filter(([, v]) => v === undefined).map(([k]) => k)];
    const names = Object.fromEntries([...set.map(([k]) => k), ...removed].map((k) => [`#${k}`, k]));
    await this.dynamoDBClient.updateItem(client, r.tenantId, r.entityKey,
      `SET ${set.map(([k]) => `#${k} = :${k}`).join(', ')} REMOVE ${removed.map((k) => `#${k}`).join(', ')}`,
      { ...Object.fromEntries(set.map(([k, v]) => [`:${k}`, v])), ':nd': 'not_delivered' }, '#delivery = :nd', names);
  }

  /** Asks messaging to deliver a pending send by id, then records what it said. */
  private async deliver(client: Client, r: BillingMessageEntity, context: RequestContext): Promise<BillingSendResult> {
    const { tenantId } = context;
    const delivery = await this.messaging.send({ schoolId: r.schoolId, studentId: r.studentId, kind: r.kind, documentId: r.documentId, messageId: r.messageId }, context);
    const at = new Date().toISOString();
    if (delivery.status !== 'queued' && delivery.status !== 'duplicate') {
      await this.dynamoDBClient.updateItem(client, tenantId, r.entityKey, 'SET #d = :nd, #why = :why, updatedAt = :at', { ':nd': 'not_delivered', ':why': delivery.status, ':at': at, ':p': 'pending' }, '#d = :p', { '#d': 'delivery', '#why': 'reason' })
        .catch((err) => { if (!isConditionFailure(err)) throw err; });
      return { kind: r.kind, id: r.documentId, status: 'not_delivered', reason: delivery.status };
    }
    let sent: BillingMessageEntity;
    try {
      sent = await this.dynamoDBClient.updateItem<BillingMessageEntity>(client, tenantId, r.entityKey,
        'SET #d = :q, #ids = :ids, #who = :who, #reach = :reach, updatedAt = :at',
        { ':q': 'queued', ':ids': delivery.sendIds, ':who': delivery.recipients, ':reach': delivery.reach, ':at': at, ':p': 'pending' }, '#d = :p',
        { '#d': 'delivery', '#ids': 'sendIds', '#who': 'recipients', '#reach': 'reach' });
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      const now = await this.dynamoDBClient.getItem<BillingMessageEntity>(client, tenantId, r.entityKey, { consistentRead: true });
      if (!now) throw err;
      sent = now;
    }
    this.logger.log({ action: 'billing_message.sent', kind: r.kind, reach: delivery.reach, duplicate: delivery.status === 'duplicate' });
    return recorded(sent, 'sent');
  }

  /** The figures from the ledger the message carries, or why this document cannot be sent. */
  private async figures(client: Client, tenantId: string, schoolId: string, kind: BillingDocumentKind, id: string): Promise<Figures | { status: 'not_found' } | { status: 'not_sendable'; reason: NotSendableReason }> {
    if (kind === 'invoice') {
      const inv = await this.dynamoDBClient.getItem<InvoiceEntity>(client, tenantId, EntityKeyBuilder.invoice(schoolId, id));
      if (!inv || inv.schoolId !== schoolId) return { status: 'not_found' };
      if (inv.status === 'draft' || inv.status === 'cancelled' || inv.status === 'written_off') return { status: 'not_sendable', reason: inv.status };
      const amountPaisa = toPaisa(inv.amountDue ?? 0);
      if (inv.status === 'paid' || amountPaisa <= 0) return { status: 'not_sendable', reason: 'paid' };
      return { studentId: inv.studentId, number: inv.invoiceNumber, amountPaisa, ...(CURRENCY_RE.test(inv.currency ?? '') ? { currency: inv.currency } : {}), ...(inv.dueDate ? { dueDate: inv.dueDate.slice(0, 10) } : {}) };
    }
    const pay = await this.dynamoDBClient.getItem<PaymentEntity>(client, tenantId, EntityKeyBuilder.payment(schoolId, id));
    if (!pay || pay.schoolId !== schoolId) return { status: 'not_found' };
    if (pay.status !== 'completed') return { status: 'not_sendable', reason: 'not_completed' };
    if (!pay.receiptNumber) return { status: 'not_sendable', reason: 'no_receipt' };
    if (!pay.studentId) return { status: 'not_sendable', reason: 'family_payment' };
    const amountPaisa = toPaisa(pay.amount ?? 0);
    if (amountPaisa <= 0) return { status: 'not_sendable', reason: 'not_completed' };
    return { studentId: pay.studentId, number: pay.receiptNumber, amountPaisa, ...(CURRENCY_RE.test(pay.currency ?? '') ? { currency: pay.currency } : {}), ...(pay.paidAt ? { paidAt: pay.paidAt } : {}) };
  }

  async status(schoolId: string, kind: BillingDocumentKind, ids: string[], context: RequestContext): Promise<{ items: BillingDocumentStatus[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const unique = [...new Set(ids)];
    const records = new Map<string, BillingMessageEntity[]>();
    for (const id of unique) records.set(id, await this.records(client, context.tenantId, schoolId, kind, id));
    const sendIds = [...new Set([...records.values()].flat().flatMap((r) => r.sendIds ?? []))];
    const delivery = sendIds.length > 0 ? await this.messaging.delivery(schoolId, sendIds, context) : new Map<string, SendDelivery>();

    const items = unique.map((id): BillingDocumentStatus => {
      const messages = (records.get(id) ?? [])
        .map((r) => messageStatus(r, delivery))
        .sort((a, b) => (a.sentAt < b.sentAt ? 1 : -1));
      const top = best(messages);
      return { kind, id, state: top?.state ?? 'not_sent', ...(top ? { at: top.at } : {}), deliveryKnown: !!delivery, messages };
    });
    return { items };
  }

  private async records(client: Client, tenantId: string, schoolId: string, kind: BillingDocumentKind, id: string): Promise<BillingMessageEntity[]> {
    const page = await this.dynamoDBClient.query<BillingMessageEntity>(client, tenantId, billingMessageKey(schoolId, kind, id), undefined, undefined, undefined, 50);
    return page.items.filter((r) => r.entityType === 'BILLING_MSG' && queued(r));
  }
}

function messageStatus(r: BillingMessageEntity, delivery: Map<string, SendDelivery> | undefined): BillingMessageStatus {
  if (!delivery) {
    return {
      messageId: r.messageId, sentAt: r.sentAt, sentBy: r.sentBy, state: 'sent', at: r.sentAt,
      people: (r.recipients ?? []).map((p) => ({ name: p.name, state: 'sent', at: r.sentAt, channels: {} })),
    };
  }
  const sends = (r.sendIds ?? []).map((s) => delivery.get(s)).filter((s): s is SendDelivery => !!s && s.found);
  const people = peopleStatus(r.recipients ?? [], sends, r.sentAt);
  const top = best(people);
  return { messageId: r.messageId, sentAt: r.sentAt, sentBy: r.sentBy, state: top?.state ?? 'queued', at: top?.at ?? r.sentAt, people };
}

function recorded(r: BillingMessageEntity, status: 'sent' | 'already_sent'): BillingSendResult {
  return { kind: r.kind, id: r.documentId, status, messageId: r.messageId, sentAt: r.sentAt, sentBy: r.sentBy, reach: r.reach };
}
