import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { formatCurrency } from '@aibrains/shared-types';
import { decodeKey } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { Student } from '../../common/entities/student.entity';
import type { RequestContext } from '../../common/entities';
import { isPartyKey, type ChannelOutcome, type DeliveryChannel, type DeliveryMarkerEntity } from '../delivery/message-delivery';
import { SystemMessageError, SystemMessagesService, type SystemMessageEntity, type SystemSendResult } from '../system/system-messages.service';
import { familyGuardian, whatsappReach, type WhatsappDoneEntity } from '../whatsapp/whatsapp-queue.service';
import type { WhatsappQueueItemDto } from '@aibrains/shared-types';
import { FinanceBillingMessageReader, type FinanceBillingMessage } from './finance-billing-message-reader';
import { loadContactBlock, type ContactBlock } from '../contact-block';
import { readingGuardians } from '../../common/record-access';

/** Finance staff. Sending a bill or a receipt moves no money, so the vice principal may. */
/** Who may read delivery: finance staff at the school. */
export const BILLING_MESSAGE_STAFF: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Accountant']);
/** Who may send: a message about money is a money job, and the vice principal never acts on money (RULES 9). */
export const BILLING_MESSAGE_SENDERS: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'Accountant']);
export const BILLING_MESSAGE_SOURCES = { invoice: 'finance.invoice', receipt: 'finance.receipt' } as const;
/** Sends whose delivery finance staff may read: invoices, receipts and fee reminders. */
const READABLE_SOURCES: ReadonlySet<string> = new Set([...Object.values(BILLING_MESSAGE_SOURCES), 'finance.fee_reminder']);
export const BILLING_PUSH_TITLE = 'Message from school';
export const BILLING_PUSH_BODY = 'You have a new message about fees.';
export const BILLING_DELIVERY_MAX_SENDS = 100;
const FAMILY_LINK = '/fees';

/** Ids only. The number, amount and date in the message are read from finance's record. */
export const billingMessageSchema = z.object({
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
  kind: z.enum(['invoice', 'receipt']),
  documentId: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/),
  messageId: z.string().regex(/^[0-9a-f]{32}$/),
}).strict();
export type BillingMessageDto = z.infer<typeof billingMessageSchema>;

export const BILLING_PREVIEW_MAX_STUDENTS = 200;
export const billingPreviewSchema = z.object({
  schoolId: z.string().uuid(),
  studentIds: z.array(z.string().uuid()).min(1).max(BILLING_PREVIEW_MAX_STUDENTS),
  /** One student of the run, with the figures the finance preview gave, to word the message. */
  sample: z.object({
    studentId: z.string().uuid(),
    amountPaisa: z.number().int().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).strict().optional(),
}).strict();
export type BillingPreviewDto = z.infer<typeof billingPreviewSchema>;

export type BillingPreviewChannel = 'app' | 'whatsapp' | 'none';
export interface BillingPreview {
  message?: { title: string; body: string };
  families: Array<{ payer?: { name: string }; channel: BillingPreviewChannel; blockedReason?: WhatsappQueueItemDto['blockedReason']; studentIds: string[] }>;
  totals: { students: number; families: number; app: number; whatsapp: number; none: number };
  notFound: string[];
}

export const billingDeliveryQuerySchema = z.object({
  schoolId: z.string().uuid(),
  sendIds: z.string().transform((s) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))])
    .pipe(z.array(z.string().regex(/^[0-9a-f]{32}$/)).min(1).max(BILLING_DELIVERY_MAX_SENDS)),
}).strict();
export type BillingDeliveryQuery = z.infer<typeof billingDeliveryQuerySchema>;

export interface BillingReach { inApp: number; push: number; whatsapp: number }
export interface BillingRecipient { party: string; name: string }
export type BillingMessageAnswer =
  | { status: 'queued' | 'duplicate'; sendIds: string[]; reach: BillingReach; recipients: BillingRecipient[] }
  | { status: 'disabled' | 'no_family' };

export type ChannelRecord = ChannelOutcome & { at: string; readAt?: string; staff?: { status: 'opened' | 'skipped'; at: string } };
export interface SendDelivery {
  sendId: string;
  found: boolean;
  createdAt?: string;
  notBefore?: string;
  channels?: DeliveryChannel[];
  people: Array<{ party: string; claimedAt: string; outcomes: Partial<Record<DeliveryChannel, ChannelRecord>> }>;
}

const money = (p: number, currency?: string) => (currency ? formatCurrency(p / 100, currency) : (p / 100).toFixed(2));

/** The in-app words, from finance's recorded figures. This is the only wording a family sees. */
export function billingMessageText(studentName: string, dto: Pick<FinanceBillingMessage, 'kind' | 'number' | 'amountPaisa' | 'currency' | 'dueDate' | 'paidOn'>): { title: string; body: string } {
  if (dto.kind === 'invoice') {
    return {
      title: `Invoice ${dto.number}`,
      body: [`Invoice ${dto.number} for ${studentName}.`, `Amount due: ${money(dto.amountPaisa, dto.currency)}${dto.dueDate ? `, due ${dto.dueDate}` : ''}.`].join('\n'),
    };
  }
  return {
    title: `Receipt ${dto.number}`,
    body: [`Receipt ${dto.number} for ${studentName}.`, `Paid: ${money(dto.amountPaisa, dto.currency)}${dto.paidOn ? ` on ${dto.paidOn}` : ''}.`].join('\n'),
  };
}

/**
 * #2360 — sends a family the message for one invoice or receipt that finance
 * has checked and recorded: the request names ids only, and the number,
 * amount and date are read from finance's record under the caller's token.
 * Reads back what the delivery spine recorded for such
 * sends. Each guardian with a login gets the in-app message and a separate
 * content-free web push; a family with no login goes on the WhatsApp tap
 * queue. No email and no SMS: nothing here can report a bounce.
 */
@Injectable()
export class BillingMessagesService {
  private readonly logger = new Logger(BillingMessagesService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly messages: SystemMessagesService,
    private readonly finance: FinanceBillingMessageReader,
  ) {}

  private async assertRole(schoolId: string, roles: ReadonlySet<string>, message: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!roles.has(scope.role ?? '')) {
      throw new ForbiddenException({ code: 'BILLING_MESSAGE_NOT_ALLOWED', message });
    }
  }

  async send(dto: BillingMessageDto, context: RequestContext): Promise<BillingMessageAnswer> {
    await this.assertRole(dto.schoolId, BILLING_MESSAGE_SENDERS, 'Only the principal, an accountant or an admin can send an invoice or receipt message', context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const student = await this.ddb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(dto.studentId));
    if (!student || student.primarySchoolId !== dto.schoolId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school' });
    }
    const doc = await this.finance.message(dto.schoolId, dto.kind, dto.documentId, dto.messageId, context);
    if (!doc || doc.messageId !== dto.messageId || doc.kind !== dto.kind || doc.documentId !== dto.documentId || doc.studentId !== dto.studentId) {
      throw new NotFoundException({ code: 'BILLING_MESSAGE_NOT_FOUND', message: 'No invoice or receipt message waiting to be sent for this student' });
    }
    const guardians = readingGuardians(student);
    if (guardians.length === 0) return { status: 'no_family' };

    const block = await loadContactBlock(this.ddb, context.tenantId);
    const recipients: BillingRecipient[] = [];
    for (const g of guardians) {
      const party = `guardian:${g.userId}`;
      if (!g.userId || g.contactRestricted || block.login(g.userId) || !isPartyKey(party) || recipients.some((r) => r.party === party)) continue;
      recipients.push({ party, name: `${g.firstName ?? ''} ${g.lastName ?? ''}`.trim() });
    }
    const studentName = nameOf(student);
    const { title, body } = billingMessageText(studentName, doc);
    const base = { schoolId: dto.schoolId, source: BILLING_MESSAGE_SOURCES[dto.kind], category: 'billing' as const, link: FAMILY_LINK, studentId: dto.studentId };
    const ctx = { tenantId: context.tenantId };

    try {
      if (recipients.length > 0) {
        const parties = recipients.map((r) => r.party);
        const withheld = [...new Set(guardians.filter((g) => g.userId && (g.contactRestricted || block.login(g.userId))).map((g) => `guardian:${g.userId}`))];
        const inbox = await this.messages.send(ctx, { ...base, withheld, dedupeKey: `${dto.messageId}:inbox`, recipients: parties, title, body, channels: ['in_app'] });
        if (inbox.status === 'disabled') return { status: 'disabled' };
        const push = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.messageId}:push`, recipients: parties, title: BILLING_PUSH_TITLE, body: BILLING_PUSH_BODY, channels: ['push'] });
        return { status: answer(inbox, push), sendIds: [inbox.sendId, push.sendId], reach: { inApp: parties.length, push: parties.length, whatsapp: 0 }, recipients };
      }
      const open = guardians.filter((g) => !block.person(g));
      const primary = open.find((g) => g.isPrimary) ?? open[0];
      if (!primary) {
        this.logger.warn({ action: 'billing_message.withheld', reason: 'contact_restricted', studentId: dto.studentId });
        return { status: 'no_family' };
      }
      const family = { party: `family:${dto.studentId}`, name: `${primary.firstName ?? ''} ${primary.lastName ?? ''}`.trim() };
      const tap = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.messageId}:whatsapp`, recipients: [family.party], title, body, channels: ['whatsapp'] });
      if (tap.status === 'disabled') return { status: 'disabled' };
      return { status: answer(tap), sendIds: [tap.sendId], reach: { inApp: 0, push: 0, whatsapp: 1 }, recipients: [family] };
    } catch (err) {
      if (err instanceof SystemMessageError) throw new BadRequestException({ code: err.code, message: err.message });
      throw err;
    }
  }

  /**
   * #2671 — how each family in a bill run would be reached, and the words one
   * of them would get, by the rules `send` uses. Writes and sends nothing.
   */
  async preview(dto: BillingPreviewDto, context: RequestContext): Promise<BillingPreview> {
    await this.assertRole(dto.schoolId, BILLING_MESSAGE_STAFF, 'Only finance staff can preview invoice messages', context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const ids = [...new Set(dto.studentIds)];
    const keys = ids.map((studentId) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) }));
    const students = new Map(
      (await this.ddb.batchGetItems<Student>(client, keys))
        .filter((s) => s.primarySchoolId === dto.schoolId)
        .map((s) => [s.studentId, s]),
    );

    const block = await loadContactBlock(this.ddb, context.tenantId);
    const families = new Map<string, BillingPreview['families'][number]>();
    const notFound: string[] = [];
    for (const studentId of ids) {
      const student = students.get(studentId);
      if (!student) {
        notFound.push(studentId);
        continue;
      }
      const reach = reachOf(student, block);
      // Consent is held per student, so one blocked sibling means the family will not get every bill.
      const blocked = reach.channel === 'whatsapp'
        ? (await whatsappReach(this.ddb, client, context.tenantId, studentId, familyGuardian(student, block)!, block)).blocked
        : undefined;
      let family = families.get(reach.key);
      if (family) family.studentIds.push(studentId);
      else families.set(reach.key, (family = { ...(reach.payer ? { payer: reach.payer } : {}), channel: reach.channel, studentIds: [studentId] }));
      if (blocked) Object.assign(family, { channel: 'none', blockedReason: family.blockedReason ?? blocked });
    }

    const list = [...families.values()];
    const count = (channel: BillingPreviewChannel) => list.filter((f) => f.channel === channel).length;
    const sampled = dto.sample ? students.get(dto.sample.studentId) : undefined;
    return {
      ...(dto.sample && sampled
        ? { message: billingMessageText(nameOf(sampled), { kind: 'invoice', number: '[invoice number]', ...dto.sample }) }
        : {}),
      families: list,
      totals: { students: students.size, families: list.length, app: count('app'), whatsapp: count('whatsapp'), none: count('none') },
      notFound,
    };
  }

  /**
   * What the delivery spine recorded for each send, person by person: the
   * channel outcomes, the time an in-app copy was opened, and what staff did
   * on the WhatsApp tap queue. A send that is not a finance send reads as
   * not found, so this cannot be used to look at other messages.
   */
  async delivery(query: BillingDeliveryQuery, context: RequestContext): Promise<{ items: SendDelivery[] }> {
    await this.assertRole(query.schoolId, BILLING_MESSAGE_STAFF, 'Only finance staff can read invoice and receipt messages', context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const keys = query.sendIds.map((sendId) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.systemMessage(query.schoolId, sendId) }));
    const sends = new Map((await this.ddb.batchGetItems<SystemMessageEntity>(client, keys)).map((m) => [m.sendId, m]));
    const items: SendDelivery[] = [];
    for (const sendId of query.sendIds) {
      const message = sends.get(sendId);
      if (!message || message.schoolId !== query.schoolId || !READABLE_SOURCES.has(message.source)) {
        items.push({ sendId, found: false, people: [] });
        continue;
      }
      const markers = await this.markers(client, context.tenantId, query.schoolId, sendId);
      const people: SendDelivery['people'] = [];
      for (const m of markers) {
        const outcomes: SendDelivery['people'][number]['outcomes'] = {};
        for (const [channel, o] of Object.entries(m.outcomes ?? {}) as Array<[DeliveryChannel, ChannelOutcome & { at: string }]>) {
          outcomes[channel] = { status: o.status, at: o.at, ...(o.reason ? { reason: o.reason } : {}) };
        }
        if (outcomes.in_app && m.readAt) outcomes.in_app.readAt = m.readAt;
        if (outcomes.whatsapp?.status === 'sent') {
          const done = await this.ddb.getItem<WhatsappDoneEntity>(client, context.tenantId, EntityKeyBuilder.waDone(query.schoolId, sendId, m.party));
          if (done) outcomes.whatsapp.staff = { status: done.status, at: done.at };
        }
        people.push({ party: m.party, claimedAt: m.claimedAt, outcomes });
      }
      for (const party of message.withheldNoContact ?? []) {
        const skipped = { status: 'skipped' as const, reason: 'contact_restricted', at: message.createdAt };
        people.push({ party, claimedAt: message.createdAt, outcomes: Object.fromEntries(message.channels.map((c) => [c, skipped])) });
      }
      items.push({
        sendId, found: true, createdAt: message.createdAt, channels: message.channels,
        ...(message.notBefore ? { notBefore: message.notBefore } : {}), people,
      });
    }
    return { items };
  }

  private async markers(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, tenantId: string, schoolId: string, sendId: string): Promise<Array<DeliveryMarkerEntity & { readAt?: string }>> {
    const prefix = `MSG_DELIVERY#${schoolId}#send:${sendId}#`;
    const out: Array<DeliveryMarkerEntity & { readAt?: string }> = [];
    let start: Record<string, unknown> | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await this.ddb.query<DeliveryMarkerEntity & { readAt?: string }>(client, tenantId, prefix, undefined, undefined, undefined, 500, start);
      out.push(...res.items);
      if (!res.hasMore || !res.lastEvaluatedKey) break;
      start = decodeKey(res.lastEvaluatedKey);
    }
    return out;
  }
}

const nameOf = (p: { firstName?: string; lastName?: string }) => `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim();

function reachOf(student: Student, block: ContactBlock): { key: string; channel: BillingPreviewChannel; payer?: { name: string } } {
  const guardians = readingGuardians(student);
  const withLogin = guardians.filter((g) => g.userId && !g.contactRestricted && !block.login(g.userId) && isPartyKey(`guardian:${g.userId}`));
  const payer = (list: typeof guardians) => list.find((g) => g.isPrimary) ?? list[0];
  if (withLogin.length > 0) {
    return { key: `app:${[...new Set(withLogin.map((g) => g.userId))].sort().join(',')}`, channel: 'app', payer: { name: nameOf(payer(withLogin)!) } };
  }
  const primary = payer(guardians.filter((g) => !block.person(g)));
  if (!primary) return { key: `none:${student.studentId}`, channel: 'none' };
  return { key: `whatsapp:${primary.contactId || primary.guardianId || student.studentId}`, channel: 'whatsapp', payer: { name: nameOf(primary) } };
}

const answer = (...sends: SystemSendResult[]): 'queued' | 'duplicate' => (sends.every((s) => s.status === 'duplicate') ? 'duplicate' : 'queued');
