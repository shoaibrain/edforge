import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import {
  COLLECTION_NOTE_PREFIX, createCollectionNoteEntity, isLiveNote, type CollectionNoteEntity, type FeeReminderBill, type FeeReminderRecord,
} from '../common/entities/collection-note.entity';
import { addDays, daysBetween, schoolDayOfStored } from '../common/utils/school-days';
import { REMINDER_QUIET_DAYS } from '../student-accounts/follow-up';
import { FeeReminderMessagingClient, type FeeReminderReach } from './fee-reminder-messaging';
import { FEE_REMINDER_MAX_BILLS, billsOf, nextAllowedOn, reminderNoteId, type ReminderInvoiceRow } from './fee-reminders';

export type FeeReminderStatus = 'sent' | 'waiting' | 'already_sent' | 'too_soon' | 'nothing_owed' | 'no_account' | 'not_delivered';

export interface FeeReminderResult {
  studentId: string;
  status: FeeReminderStatus;
  noteId?: string;
  sentAt?: string;
  sentBy?: string;
  totalPaisa?: number;
  bills?: FeeReminderBill[];
  reach?: FeeReminderReach;
  lastSentAt?: string;
  nextAllowedOn?: string;
  reason?: FeeReminderRecord['reason'];
}

/** What messaging may put in the family's message: the recorded figures, never the caller's. */
export interface FeeReminderForDelivery {
  noteId: string;
  studentId: string;
  currency?: string;
  totalPaisa: number;
  billCount: number;
  bills: Array<{ invoiceNumber: string; amountDuePaisa: number; dueDate?: string }>;
}

export interface FeeReminderResponse {
  quietDays: number;
  results: FeeReminderResult[];
}

interface ReminderWindowEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'FEE_REMINDER_WINDOW';
  lastDay: string;
  sentAt: string;
  noteId: string;
}

/** The WhatsApp list drops an entry after this long (academics `WHATSAPP_QUEUE_RETENTION_DAYS`). */
const WAITING_LAPSES_DAYS = 30;

type Standing =
  | { state: 'waiting' }
  | { state: 'reached'; note: CollectionNoteEntity }
  | { state: 'gone' }
  | { state: 'unknown'; reason: 'messaging_off' };

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

const windowKey = (schoolId: string, studentId: string) => `FEE_REMINDER_WINDOW#${schoolId}#${studentId}`;
const INVOICE_PROJECTION = '#invoiceId, #invoiceNumber, #schoolId, #status, #amountDue, #dueDate, #currency';
const INVOICE_NAMES = {
  '#invoiceId': 'invoiceId', '#invoiceNumber': 'invoiceNumber', '#schoolId': 'schoolId', '#status': 'status',
  '#amountDue': 'amountDue', '#dueDate': 'dueDate', '#currency': 'currency',
};

/**
 * Who may press Remind: the role FinanceStaffGuard admitted the caller under
 * (request.financeSchoolRole, carried as context.schoolRole). A reminder is a
 * money job, and the vice principal never acts on money (RULES 9).
 */
export const FEE_REMINDER_SENDER_ROLES: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'Accountant']);

/** updateItem turns a failed condition into a ConflictException; putItem and deleteItem pass the SDK error through. */
const isConditionFailure = (err: unknown) => err instanceof ConflictException || (err as { name?: string } | null)?.name === 'ConditionalCheckFailedException';

/**
 * #2359 — the Remind button. For each account it names the open bills from
 * the ledger, keeps to one reminder per account in `REMINDER_QUIET_DAYS` (a
 * reminder recorded by hand counts too), writes the collection note that is
 * the family's record of it, and only then asks academics messaging to
 * deliver it by id. Messaging reads the figures back from that note
 * (`forDelivery`), so no figure in a message comes from a request.
 *
 * A send claims the account's reminder window first with a conditional
 * write, so two people pressing Remind at once send once. The note id comes
 * from the idempotency key: a repeat of a delivered send answers
 * `already_sent`, a repeat of one left `pending` asks messaging again (its
 * dedupe key sends nothing new), and a repeat of one messaging did not queue
 * starts over from the ledger. A note messaging did not queue stays as
 * `not_delivered`, hidden from the account's notes and the quiet days.
 *
 * `sent` means the family has it in the app. A family on the school's
 * WhatsApp list answers `waiting`: the quiet days start only once the office
 * has opened the message, which the next press asks messaging about.
 * Only bills that are due or late are named.
 */
@Injectable()
export class FeeRemindersService {
  private readonly logger = new Logger(FeeRemindersService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly messaging: FeeReminderMessagingClient,
  ) {}

  async send(schoolId: string, studentIds: string[], idempotencyKey: string, context: RequestContext, now: Date = new Date()): Promise<FeeReminderResponse> {
    if (!FEE_REMINDER_SENDER_ROLES.has(context.schoolRole ?? '')) {
      throw new ForbiddenException({ code: 'FEE_REMINDER_NOT_ALLOWED', message: 'Only the principal, an accountant or an admin can send a fee reminder' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    const today = localIsoDate(timeZone, now);
    const results: FeeReminderResult[] = [];
    for (const studentId of [...new Set(studentIds)]) {
      results.push(await this.sendOne(client, schoolId, studentId, idempotencyKey, today, timeZone, context, now));
    }
    return { quietDays: REMINDER_QUIET_DAYS, results };
  }

  /**
   * The figures messaging puts in a reminder, read from the recorded note
   * (which billsOf took from the ledger). Only a note still waiting for
   * delivery is answered, so nothing a client sends can change a figure or
   * deliver a reminder twice.
   */
  async forDelivery(schoolId: string, noteId: string, context: RequestContext): Promise<FeeReminderForDelivery> {
    if (!FEE_REMINDER_SENDER_ROLES.has(context.schoolRole ?? '')) {
      throw new ForbiddenException({ code: 'FEE_REMINDER_NOT_ALLOWED', message: 'Only the principal, an accountant or an admin can send a fee reminder' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const note = await this.dynamoDBClient.getItem<CollectionNoteEntity>(client, context.tenantId, `${COLLECTION_NOTE_PREFIX}${schoolId}#${noteId}`, { consistentRead: true });
    if (!note || note.kind !== 'notice' || note.schoolId !== schoolId || !note.reminder || note.reminder.delivery !== 'pending') {
      throw new NotFoundException({ code: 'FEE_REMINDER_NOT_FOUND', message: 'No fee reminder waiting to be sent' });
    }
    const { reminder } = note;
    return {
      noteId: note.noteId,
      studentId: note.studentId,
      ...(reminder.currency ? { currency: reminder.currency } : {}),
      totalPaisa: reminder.totalPaisa,
      billCount: reminder.bills.length,
      bills: reminder.bills.slice(0, FEE_REMINDER_MAX_BILLS).map((b) => ({ invoiceNumber: b.invoiceNumber, amountDuePaisa: b.amountDuePaisa, ...(b.dueDate ? { dueDate: b.dueDate } : {}) })),
    };
  }

  private async sendOne(client: Client, schoolId: string, studentId: string, idempotencyKey: string, today: string, timeZone: string | null, context: RequestContext, now: Date): Promise<FeeReminderResult> {
    const { tenantId } = context;
    const noteId = reminderNoteId(tenantId, schoolId, studentId, idempotencyKey);
    const noteKey = `${COLLECTION_NOTE_PREFIX}${schoolId}#${noteId}`;
    const existing = await this.dynamoDBClient.getItem<CollectionNoteEntity>(client, tenantId, noteKey, { consistentRead: true });
    if (existing?.reminder?.delivery === 'waiting') {
      const standing = await this.standing(client, existing, today, timeZone, context);
      if (standing.state === 'waiting') return recorded(existing, 'waiting');
      if (standing.state === 'reached') return recorded(standing.note, 'already_sent');
      if (standing.state === 'unknown') return { studentId, status: 'not_delivered', reason: standing.reason };
      return recorded(existing, 'not_delivered');
    }
    if (existing && existing.reminder?.delivery !== 'pending' && existing.reminder?.delivery !== 'not_delivered') return recorded(existing, 'already_sent');
    if (existing?.reminder?.delivery === 'pending') return this.deliver(client, existing, today, context);

    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(client, tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId));
    if (!account) return { studentId, status: 'no_account' };

    const { bills, totalPaisa, currency } = billsOf(await this.studentInvoices(client, tenantId, studentId), schoolId, today);
    if (bills.length === 0 || totalPaisa <= 0) return { studentId, status: 'nothing_owed' };

    const notices = await this.notices(client, tenantId, schoolId, studentId);
    let last = notices.find(isLiveNote);
    const listed = notices.find((n) => n.reminder?.delivery === 'waiting');
    if (listed) {
      const standing = await this.standing(client, listed, today, timeZone, context);
      if (standing.state === 'waiting') return recorded(listed, 'waiting');
      if (standing.state === 'unknown') return { studentId, status: 'not_delivered', reason: standing.reason };
      if (standing.state === 'reached' && (!last || standing.note.createdAt > last.createdAt)) last = standing.note;
    }
    const waitUntil = nextAllowedOn(last && schoolDayOfStored(last.createdAt, timeZone), today, REMINDER_QUIET_DAYS);
    if (last && waitUntil) return { studentId, status: 'too_soon', lastSentAt: last.createdAt, nextAllowedOn: waitUntil };

    const sentAt = now.toISOString();
    const claim = await this.claimWindow(client, tenantId, schoolId, studentId, noteId, today, sentAt);
    if (claim) return { studentId, status: 'too_soon', lastSentAt: claim.sentAt, nextAllowedOn: addDays(claim.lastDay, REMINDER_QUIET_DAYS) };

    // The record comes first: messaging reads the figures from it, never from a request.
    const note = createCollectionNoteEntity(tenantId, schoolId, {
      kind: 'notice',
      studentId,
      channel: 'in_app',
      text: `Fee reminder: ${bills.length} ${bills.length === 1 ? 'bill' : 'bills'}`,
      reminder: { idempotencyKey, ...(currency ? { currency } : {}), totalPaisa, bills, delivery: 'pending' },
    }, context.userId, noteId, sentAt);
    try {
      if (existing) {
        await this.dynamoDBClient.updateItem(client, tenantId, noteKey,
          'SET #r = :r, #ch = :ch, #tx = :tx, createdAt = :at, createdBy = :by, updatedAt = :at, updatedBy = :by, gsi1sk = :sk',
          { ':r': note.reminder, ':ch': note.channel, ':tx': note.text, ':at': sentAt, ':by': context.userId, ':sk': note.gsi1sk, ':nd': 'not_delivered' },
          '#r.#d = :nd', { '#r': 'reminder', '#d': 'delivery', '#ch': 'channel', '#tx': 'text' });
      } else {
        await this.dynamoDBClient.putItem(client, note, 'attribute_not_exists(entityKey)');
      }
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      const first = await this.dynamoDBClient.getItem<CollectionNoteEntity>(client, tenantId, noteKey, { consistentRead: true });
      if (!first) throw err;
      if (first.reminder?.delivery === 'pending') return this.deliver(client, first, today, context);
      return recorded(first, first.reminder?.delivery === 'waiting' || first.reminder?.delivery === 'not_delivered' ? first.reminder.delivery : 'already_sent');
    }
    return this.deliver(client, note, today, context);
  }

  /** Asks messaging to deliver a pending note, then records what it said. */
  private async deliver(client: Client, note: CollectionNoteEntity, today: string, context: RequestContext): Promise<FeeReminderResult> {
    const { tenantId } = context;
    const { schoolId, studentId, noteId, entityKey } = note;
    const delivery = await this.messaging.deliver({ schoolId, studentId, noteId }, context);
    const names = { '#r': 'reminder', '#d': 'delivery' };
    if (delivery.status === 'messaging_off' || delivery.status === 'no_family' || delivery.status === 'messaging_unavailable' || delivery.status === 'not_reachable') {
      const reason = delivery.status === 'not_reachable' ? delivery.reason : delivery.status;
      await this.markNotDelivered(client, tenantId, entityKey, 'pending', reason);
      await this.releaseWindow(client, tenantId, schoolId, studentId, noteId);
      return { studentId, status: 'not_delivered', reason };
    }
    const reach = delivery.status === 'queued' || delivery.status === 'duplicate' ? delivery.reach : { inApp: 0, push: 0, whatsapp: 1 };
    const state = reach.inApp > 0 ? 'queued' : 'waiting';
    let saved: CollectionNoteEntity;
    try {
      saved = await this.dynamoDBClient.updateItem<CollectionNoteEntity>(client, tenantId, entityKey,
        'SET #r.#d = :q, #r.reach = :reach, #ch = :ch', { ':q': state, ':reach': reach, ':ch': state === 'queued' ? 'in_app' : 'whatsapp', ':p': 'pending' },
        '#r.#d = :p', { ...names, '#ch': 'channel' });
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      const now = await this.dynamoDBClient.getItem<CollectionNoteEntity>(client, tenantId, entityKey, { consistentRead: true });
      if (!now) throw err;
      saved = now;
    }
    this.logger.log({ action: 'fee_reminder.sent', schoolId, bills: note.reminder?.bills.length, reach, duplicate: delivery.status === 'duplicate' });
    if (saved.reminder?.delivery !== 'waiting') return recorded(saved, 'sent');
    // Nothing has reached the family yet, so no quiet days: the listed note itself stops a second one.
    await this.releaseWindow(client, tenantId, schoolId, studentId, noteId);
    if (delivery.status !== 'reached') return recorded(saved, 'waiting');
    return recorded(await this.markReached(client, tenantId, saved, delivery.at), 'sent');
  }

  /** Where a reminder on the WhatsApp list stands now, recorded on its note. */
  private async standing(client: Client, note: CollectionNoteEntity, today: string, timeZone: string | null, context: RequestContext): Promise<Standing> {
    const { tenantId } = context;
    const { schoolId, studentId, noteId, entityKey } = note;
    if (daysBetween(schoolDayOfStored(note.createdAt, timeZone), today) > WAITING_LAPSES_DAYS) {
      await this.markNotDelivered(client, tenantId, entityKey, 'waiting', 'skipped');
      return { state: 'gone' };
    }
    const answer = await this.messaging.deliver({ schoolId, studentId, noteId }, context);
    if (answer.status === 'reached') return { state: 'reached', note: await this.markReached(client, tenantId, note, answer.at) };
    if (answer.status === 'not_reachable') {
      await this.markNotDelivered(client, tenantId, entityKey, 'waiting', answer.reason);
      note.reminder = { ...note.reminder!, delivery: 'not_delivered', reason: answer.reason };
      return { state: 'gone' };
    }
    if (answer.status === 'messaging_off') return { state: 'unknown', reason: answer.status };
    return { state: 'waiting' };
  }

  /** The office opened it: it is a notice from that moment, and the quiet days count from then. */
  private async markReached(client: Client, tenantId: string, note: CollectionNoteEntity, at: string): Promise<CollectionNoteEntity> {
    const { gsi1sk } = createCollectionNoteEntity(tenantId, note.schoolId, { kind: note.kind, studentId: note.studentId, channel: note.channel, text: note.text }, note.createdBy, note.noteId, at);
    try {
      return await this.dynamoDBClient.updateItem<CollectionNoteEntity>(client, tenantId, note.entityKey,
        'SET #r.#d = :q, createdAt = :at, updatedAt = :at, gsi1sk = :sk', { ':q': 'queued', ':at': at, ':sk': gsi1sk, ':w': 'waiting' },
        '#r.#d = :w', { '#r': 'reminder', '#d': 'delivery' });
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      return (await this.dynamoDBClient.getItem<CollectionNoteEntity>(client, tenantId, note.entityKey, { consistentRead: true })) ?? note;
    }
  }

  private async markNotDelivered(client: Client, tenantId: string, entityKey: string, from: 'pending' | 'waiting', reason: NonNullable<FeeReminderRecord['reason']>): Promise<void> {
    const was = from === 'pending' ? ':p' : ':w';
    await this.dynamoDBClient.updateItem(client, tenantId, entityKey, `SET #r.#d = :nd, #r.reason = :why`, { ':nd': 'not_delivered', ':why': reason, [was]: from }, `#r.#d = ${was}`, { '#r': 'reminder', '#d': 'delivery' })
      .catch((err) => { if (!isConditionFailure(err)) throw err; });
  }

  private async studentInvoices(client: Client, tenantId: string, studentId: string): Promise<ReminderInvoiceRow[]> {
    const rows: ReminderInvoiceRow[] = [];
    let start: ReturnType<typeof decodeCursor>;
    for (let page = 0; page < 5; page++) {
      const result = await this.dynamoDBClient.queryGSI<ReminderInvoiceRow>(
        client, 'GSI2', GSIKeyBuilder.studentScope(tenantId, studentId), 'INVOICE#', 'begins_with',
        undefined, undefined, INVOICE_NAMES, 500, true, start, undefined, INVOICE_PROJECTION,
      );
      rows.push(...result.items);
      if (!result.lastEvaluatedKey) break;
      start = decodeCursor(result.lastEvaluatedKey);
    }
    return rows;
  }

  /** The account's notices, newest first, sent here or recorded by hand. */
  private async notices(client: Client, tenantId: string, schoolId: string, studentId: string): Promise<CollectionNoteEntity[]> {
    const page = await this.dynamoDBClient.queryGSI<CollectionNoteEntity>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `${COLLECTION_NOTE_PREFIX}${studentId}#`, 'begins_with',
      undefined, undefined, undefined, 200, false,
    );
    return page.items.filter((n) => n.kind === 'notice');
  }

  /** Claims the account's reminder window; answers the current holder when another send holds it. */
  private async claimWindow(client: Client, tenantId: string, schoolId: string, studentId: string, noteId: string, today: string, sentAt: string): Promise<ReminderWindowEntity | undefined> {
    try {
      await this.dynamoDBClient.updateItem(client, tenantId, windowKey(schoolId, studentId),
        'SET entityType = :t, lastDay = :today, sentAt = :at, noteId = :nid',
        { ':t': 'FEE_REMINDER_WINDOW', ':today': today, ':at': sentAt, ':nid': noteId, ':cutoff': addDays(today, -REMINDER_QUIET_DAYS) },
        'attribute_not_exists(entityKey) OR lastDay <= :cutoff OR noteId = :nid');
      return undefined;
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      const held = await this.dynamoDBClient.getItem<ReminderWindowEntity>(client, tenantId, windowKey(schoolId, studentId), { consistentRead: true });
      return held ?? { tenantId, entityKey: windowKey(schoolId, studentId), entityType: 'FEE_REMINDER_WINDOW', lastDay: today, sentAt, noteId: '' };
    }
  }

  /** Nothing went out: the window goes back, so the next press can send. */
  private async releaseWindow(client: Client, tenantId: string, schoolId: string, studentId: string, noteId: string): Promise<void> {
    try {
      await this.dynamoDBClient.deleteItem(client, tenantId, windowKey(schoolId, studentId), 'noteId = :nid', { ':nid': noteId });
    } catch (err) {
      if (!isConditionFailure(err)) this.logger.warn({ action: 'fee_reminder.window_release_failed', reason: err instanceof Error ? err.message : 'unknown' });
    }
  }
}

function recorded(note: CollectionNoteEntity, status: 'sent' | 'waiting' | 'already_sent' | 'not_delivered'): FeeReminderResult {
  if (status === 'not_delivered') return { studentId: note.studentId, status, ...(note.reminder?.reason ? { reason: note.reminder.reason } : {}) };
  return {
    studentId: note.studentId,
    status,
    noteId: note.noteId,
    sentAt: note.createdAt,
    sentBy: note.createdBy,
    ...(note.reminder ? { totalPaisa: note.reminder.totalPaisa, bills: note.reminder.bills, ...(note.reminder.reach ? { reach: note.reminder.reach } : {}) } : {}),
  };
}
