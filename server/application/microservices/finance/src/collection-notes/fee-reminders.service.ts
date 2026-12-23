import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import {
  COLLECTION_NOTE_PREFIX, createCollectionNoteEntity, type CollectionNoteEntity, type FeeReminderBill,
} from '../common/entities/collection-note.entity';
import { addDays } from '../common/utils/school-days';
import { REMINDER_QUIET_DAYS } from '../student-accounts/follow-up';
import { FeeReminderMessagingClient, type FeeReminderReach } from './fee-reminder-messaging';
import { FEE_REMINDER_MAX_BILLS, billsOf, nextAllowedOn, reminderNoteId, type ReminderInvoiceRow } from './fee-reminders';

export type FeeReminderStatus = 'sent' | 'already_sent' | 'too_soon' | 'nothing_owed' | 'no_account' | 'not_delivered';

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
  reason?: 'messaging_off' | 'no_family' | 'messaging_unavailable';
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

const isConditionFailure = (err: unknown) => (err as { name?: string } | null)?.name === 'ConditionalCheckFailedException';

/**
 * #2359 — the Remind button. For each account it names the open bills, keeps
 * to one reminder per account in `REMINDER_QUIET_DAYS` (a reminder recorded
 * by hand counts too), hands the message to academics messaging, and writes
 * the collection note that is the family's record of it.
 *
 * A send claims the account's reminder window first with a conditional
 * write, so two people pressing Remind at once send once. The note id comes
 * from the idempotency key, so a repeat answers `already_sent`; a repeat
 * after a failed note write reaches academics again, whose dedupe key sends
 * nothing new, and then writes the note.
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
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null), now);
    const results: FeeReminderResult[] = [];
    for (const studentId of [...new Set(studentIds)]) {
      results.push(await this.sendOne(client, schoolId, studentId, idempotencyKey, today, context, now));
    }
    return { quietDays: REMINDER_QUIET_DAYS, results };
  }

  private async sendOne(client: Client, schoolId: string, studentId: string, idempotencyKey: string, today: string, context: RequestContext, now: Date): Promise<FeeReminderResult> {
    const { tenantId } = context;
    const noteId = reminderNoteId(tenantId, schoolId, studentId, idempotencyKey);
    const noteKey = `${COLLECTION_NOTE_PREFIX}${schoolId}#${noteId}`;
    const existing = await this.dynamoDBClient.getItem<CollectionNoteEntity>(client, tenantId, noteKey);
    if (existing) return recorded(existing, 'already_sent');

    const account = await this.dynamoDBClient.getItem<BillingAccountEntity>(client, tenantId, EntityKeyBuilder.billingAccount(schoolId, studentId));
    if (!account) return { studentId, status: 'no_account' };

    const { bills, totalPaisa, currency } = billsOf(await this.studentInvoices(client, tenantId, studentId), schoolId);
    if (bills.length === 0 || totalPaisa <= 0) return { studentId, status: 'nothing_owed' };

    const last = await this.lastNotice(client, tenantId, schoolId, studentId);
    const waitUntil = nextAllowedOn(last?.createdAt.slice(0, 10), today, REMINDER_QUIET_DAYS);
    if (last && waitUntil) return { studentId, status: 'too_soon', lastSentAt: last.createdAt, nextAllowedOn: waitUntil };

    const sentAt = now.toISOString();
    const claim = await this.claimWindow(client, tenantId, schoolId, studentId, noteId, today, sentAt);
    if (claim) return { studentId, status: 'too_soon', lastSentAt: claim.sentAt, nextAllowedOn: addDays(claim.lastDay, REMINDER_QUIET_DAYS) };

    const delivery = await this.messaging.deliver({
      schoolId, studentId, dedupeKey: noteId, ...(currency ? { currency } : {}), totalPaisa,
      bills: bills.slice(0, FEE_REMINDER_MAX_BILLS).map((b) => ({ invoiceNumber: b.invoiceNumber, amountDuePaisa: b.amountDuePaisa, ...(b.dueDate ? { dueDate: b.dueDate } : {}) })),
    }, context);
    if (delivery.status !== 'queued' && delivery.status !== 'duplicate') {
      await this.releaseWindow(client, tenantId, schoolId, studentId, noteId);
      return { studentId, status: 'not_delivered', reason: delivery.status };
    }

    const note = createCollectionNoteEntity(tenantId, schoolId, {
      kind: 'notice',
      studentId,
      channel: delivery.reach.inApp > 0 ? 'in_app' : 'whatsapp',
      text: `Fee reminder: ${bills.length} ${bills.length === 1 ? 'bill' : 'bills'}`,
      reminder: { idempotencyKey, totalPaisa, bills, reach: delivery.reach },
    }, context.userId, noteId, sentAt);
    try {
      await this.dynamoDBClient.putItem(client, note, 'attribute_not_exists(entityKey)');
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      const first = await this.dynamoDBClient.getItem<CollectionNoteEntity>(client, tenantId, noteKey);
      if (first) return recorded(first, 'already_sent');
      throw err;
    }
    this.logger.log({ action: 'fee_reminder.sent', schoolId, bills: bills.length, reach: delivery.reach, duplicate: delivery.status === 'duplicate' });
    return recorded(note, 'sent');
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

  /** The account's newest notice, sent here or recorded by hand. */
  private async lastNotice(client: Client, tenantId: string, schoolId: string, studentId: string): Promise<CollectionNoteEntity | undefined> {
    const page = await this.dynamoDBClient.queryGSI<CollectionNoteEntity>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `${COLLECTION_NOTE_PREFIX}${studentId}#`, 'begins_with',
      undefined, undefined, undefined, 200, false,
    );
    return page.items.find((n) => n.kind === 'notice');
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

function recorded(note: CollectionNoteEntity, status: 'sent' | 'already_sent'): FeeReminderResult {
  return {
    studentId: note.studentId,
    status,
    noteId: note.noteId,
    sentAt: note.createdAt,
    sentBy: note.createdBy,
    ...(note.reminder ? { totalPaisa: note.reminder.totalPaisa, bills: note.reminder.bills, reach: note.reminder.reach } : {}),
  };
}
