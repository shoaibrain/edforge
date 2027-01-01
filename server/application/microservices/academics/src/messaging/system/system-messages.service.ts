import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import {
  MAX_FANOUT_RECIPIENTS, MessagingQueue, fanoutItem, fanoutTransactPut, isPartyKey,
  type ChannelAdapter, type ChannelOutcome, type DeliveryChannel, type DeliveryTarget,
} from '../delivery/message-delivery';
import type { Student } from '../../common/entities/student.entity';
import { userRecordBlocked } from '../../common/record-access';
import { loadContactBlock } from '../contact-block';

/**
 * #1798 slice 3 — system messages: one-way notes from the platform or a
 * school process (a Today nudge, a bus alert, a reminder) to families,
 * students or staff. A send writes the message row and ONE fan-out item in
 * one transaction; the delivery spine reaches each person in chunks, and the
 * `in_app` channel writes that person's inbox row. Nobody can reply to a
 * system message: replies happen in threads.
 *
 * Other modules call `send()` in process with their verified context (the
 * request context or the job item), never a tenant read from a header. `dedupeKey` makes a send
 * idempotent per source: the same (source, dedupeKey) writes once and later
 * calls answer `duplicate`. With `acadSystemMessages` off for the tenant,
 * nothing is written and the answer is `disabled`.
 */
export const SYSTEM_MESSAGE_CATEGORIES = ['attendance', 'transport', 'reminder', 'notice', 'billing', 'general'] as const;
export type SystemMessageCategory = (typeof SYSTEM_MESSAGE_CATEGORIES)[number];
export const SYSTEM_MESSAGE_CHANNELS = ['in_app', 'push', 'whatsapp'] as const satisfies readonly DeliveryChannel[];
/**
 * Kinds whose push is time-critical (#2370): a bus alert or a same-day
 * attendance alert is never held over quiet hours. It goes out at once, or not
 * at all once it is out of date (`staleAfter`).
 */
export const TIME_CRITICAL_CATEGORIES: readonly SystemMessageCategory[] = ['transport', 'attendance'];
/** How long a time-critical push stays worth sending when the sender names no `staleAfter`. */
export const TIME_CRITICAL_STALE_MINUTES: Partial<Record<SystemMessageCategory, number>> = { transport: 30, attendance: 6 * 60 };
const DEFAULT_STALE_MINUTES = 60;
export type SystemMessageChannel = (typeof SYSTEM_MESSAGE_CHANNELS)[number];
export const SYSTEM_TITLE_MAX = 120;
export const SYSTEM_BODY_MAX = 1000;
export const SYSTEM_INBOX_PAGE = 50;
/** Message and inbox rows expire this long after they are written (DynamoDB TTL). */
export const SYSTEM_MESSAGE_RETENTION_DAYS = 400;
const expiresAt = (iso: string, days = SYSTEM_MESSAGE_RETENTION_DAYS) => Math.floor(Date.parse(iso) / 1000) + Math.min(days, SYSTEM_MESSAGE_RETENTION_DAYS) * 86_400;

/**
 * The words a lock screen may show. A push is read by whoever holds the phone,
 * so these are fixed words written here: never a name, a figure, or anything a
 * person typed. A send that names none gets the first one.
 */
export const PUSH_TITLES = ['Message from school', 'New message', 'New notice from school', 'A note from school', 'A form is waiting', 'Cover cancelled', 'Cover request', 'Cover assigned', 'School bus', 'Bus near your stop'] as const;
export type PushTitle = (typeof PUSH_TITLES)[number];

export interface SystemMessageInput {
  schoolId: string;
  /** Who sends, e.g. `today.nudge` or `transport.bus_alert`: lower case, dots and underscores. */
  source: string;
  /** Unique per source for one logical message, e.g. `{routeId}:{date}:late`. */
  dedupeKey: string;
  category: SystemMessageCategory;
  /** Party keys: `guardian:{userId}`, `student:{studentId}`, `staff:{staffId}`, and `user:{userId}` for an admin with no staff record. */
  recipients: string[];
  /** Parties the caller already left out as "no contact"; recorded on the message with any this service drops. */
  withheld?: string[];
  title: string;
  body: string;
  /** What the lock screen says; `title` and `body` are read only after sign-in. */
  pushTitle?: PushTitle;
  /** An in-app path such as `/transport/routes/{id}`; never another site. */
  link?: string;
  channels?: SystemMessageChannel[];
  /** Hold delivery until then (quiet hours); the outbox sweep sends it. */
  notBefore?: Date;
  /** The push is never held over quiet hours. Defaults to true for the TIME_CRITICAL_CATEGORIES. */
  /** A child is unaccounted for: the push ignores quiet hours and a muted category. */
  safetyAlert?: true;
  timeCritical?: boolean;
  /** A push not sent by then is dropped, not sent late (the inbox row still arrives). */
  staleAfter?: Date;
  /** Keep the message this many days instead of the default; the inbox shows nothing once it is gone. */
  retentionDays?: number;
  /** The one student the message is about, when the sender knows it (a child's own bus ride). Never for an audience send. */
  studentId?: string;
  /** That student's first (or preferred) name, so a family with two children can tell notes apart. */
  studentFirstName?: string;
}

export type SystemSendStatus = 'queued' | 'duplicate' | 'disabled';
export interface SystemSendResult { status: SystemSendStatus; sendId: string; recipients: number }

export interface SystemMessageEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'SYS_MSG';
  schoolId: string;
  sendId: string;
  source: string;
  category: SystemMessageCategory;
  title: string;
  body: string;
  pushTitle?: PushTitle;
  link?: string;
  studentId?: string;
  studentFirstName?: string;
  channels: SystemMessageChannel[];
  recipientCount: number;
  /** Parties not sent to because they are marked "no contact". */
  withheldNoContact?: string[];
  createdAt: string;
  notBefore?: string;
  /** Set on push sends: the push is never held over quiet hours. */
  timeCritical?: boolean;
  /** Set on push sends: a push not sent by then is dropped. */
  staleAfter?: string;
  /** Set on push sends while `acadPushQuietHold` is on: a push in quiet hours is held, not dropped. */
  quietHold?: true;
  safetyAlert?: true;
  ttl: number;
}

export interface SystemInboxEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'SYS_INBOX';
  party: string;
  schoolId: string;
  sendId: string;
  deliveredAt: string;
  readAt?: string;
  ttl: number;
}

export interface SystemInboxItem {
  sendId: string;
  category: SystemMessageCategory;
  title: string;
  body: string;
  link?: string;
  /** Only with acadInboxStudent on, and only a student the reader is linked to. */
  studentId?: string;
  studentFirstName?: string;
  deliveredAt: string;
  readAt?: string;
}

/** Messages stored before every sender named its child still carry it in the link. */
const LINKED_CHILD_RE = /[?&]studentId=([A-Za-z0-9-]{1,64})|^\/transport\/students\/([A-Za-z0-9-]{1,64})\//;
export function messageChild(message: { studentId?: string; link?: string }): string | undefined {
  if (message.studentId) return message.studentId;
  const linked = LINKED_CHILD_RE.exec(message.link ?? '');
  return linked?.[1] ?? linked?.[2];
}

/** The child's record; a merged-away id answers from the record that survived. */
export async function survivingStudent(
  ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem'>, tenantId: string, studentId: string,
): Promise<Student | null | undefined> {
  const read = (id: string) => ddb.getItem<Student>(ddb.getSystemClient(), tenantId, EntityKeyBuilder.student(id), true);
  const student = await read(studentId);
  return student?.mergedIntoStudentId ? read(student.mergedIntoStudentId) : student;
}

/** The verified caller: a request context or a job item. */
export interface SystemMessageContext { tenantId: string }

export class SystemMessageError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const SOURCE_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,3}$/;
const LINK_RE = /^\/(?!\/)[A-Za-z0-9\-._~/?=&%#]{0,300}$/;
const ALLOWED_PARTIES = /^(guardian|student|staff|family|user):/;
const SEND_ID_RE = /^[0-9a-f]{32}$/;
const STUDENT_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export const SYSTEM_STUDENT_NAME_MAX = 60;

/** The send's id: the same (tenant, school, source, dedupeKey) always gives the same id. */
export function systemSendId(tenantId: string, schoolId: string, source: string, dedupeKey: string): string {
  return createHash('sha256').update(`${tenantId}\u0000${schoolId}\u0000${source}\u0000${dedupeKey}`).digest('hex').slice(0, 32);
}

/** Drops control characters other than tab, newline and carriage return. */
const clean = (s: string) => [...s].filter((c) => {
  const n = c.charCodeAt(0);
  return !((n < 0x20 && n !== 0x09 && n !== 0x0a && n !== 0x0d) || n === 0x7f);
}).join('').trim();

export function validateSystemMessage(input: SystemMessageInput): void {
  const bad = (code: string, msg: string) => { throw new SystemMessageError(code, msg); };
  if (!input.schoolId) bad('SYSTEM_MESSAGE_SCHOOL_REQUIRED', 'schoolId is required');
  if (!SOURCE_RE.test(input.source ?? '')) bad('SYSTEM_MESSAGE_SOURCE_INVALID', 'source must look like `area.kind`');
  if (!input.dedupeKey || input.dedupeKey.length > 200) bad('SYSTEM_MESSAGE_DEDUPE_INVALID', 'dedupeKey is required, at most 200 characters');
  if (!(SYSTEM_MESSAGE_CATEGORIES as readonly string[]).includes(input.category)) bad('SYSTEM_MESSAGE_CATEGORY_INVALID', 'unknown category');
  const title = clean(input.title ?? '');
  const body = clean(input.body ?? '');
  if (!title || title.length > SYSTEM_TITLE_MAX) bad('SYSTEM_MESSAGE_TITLE_INVALID', `title is required, at most ${SYSTEM_TITLE_MAX} characters`);
  if (!body || body.length > SYSTEM_BODY_MAX) bad('SYSTEM_MESSAGE_BODY_INVALID', `body is required, at most ${SYSTEM_BODY_MAX} characters`);
  if (input.link !== undefined && !LINK_RE.test(input.link)) bad('SYSTEM_MESSAGE_LINK_INVALID', 'link must be an in-app path starting with a single /');
  if (input.studentId !== undefined && !STUDENT_ID_RE.test(input.studentId)) bad('SYSTEM_MESSAGE_STUDENT_INVALID', 'studentId must be a student id');
  if (input.studentFirstName !== undefined && (input.studentId === undefined || clean(input.studentFirstName).length > SYSTEM_STUDENT_NAME_MAX)) {
    bad('SYSTEM_MESSAGE_STUDENT_NAME_INVALID', `studentFirstName goes with a studentId, at most ${SYSTEM_STUDENT_NAME_MAX} characters`);
  }
  const recipients = input.recipients ?? [];
  if (recipients.length === 0) bad('SYSTEM_MESSAGE_NO_RECIPIENTS', 'at least one recipient');
  if (new Set(recipients).size > MAX_FANOUT_RECIPIENTS) bad('SYSTEM_MESSAGE_TOO_MANY_RECIPIENTS', `at most ${MAX_FANOUT_RECIPIENTS} recipients`);
  if (!recipients.every((r) => isPartyKey(r) && ALLOWED_PARTIES.test(r))) bad('SYSTEM_MESSAGE_RECIPIENT_INVALID', 'recipients must be guardian:, student:, staff:, family: or user: party keys');
  const channels = input.channels ?? ['in_app'];
  if (channels.length === 0 || !channels.every((c) => (SYSTEM_MESSAGE_CHANNELS as readonly string[]).includes(c))) bad('SYSTEM_MESSAGE_CHANNEL_INVALID', 'channels are in_app, push or whatsapp');
  if (input.timeCritical !== undefined && typeof input.timeCritical !== 'boolean') bad('SYSTEM_MESSAGE_TIME_CRITICAL_INVALID', 'timeCritical is true or false');
  if (input.staleAfter !== undefined && !(input.staleAfter instanceof Date && Number.isFinite(input.staleAfter.getTime()))) bad('SYSTEM_MESSAGE_STALE_AFTER_INVALID', 'staleAfter is a date');
  if (recipients.some((r) => r.startsWith('family:')) && channels.some((c) => c !== 'whatsapp')) bad('SYSTEM_MESSAGE_FAMILY_WHATSAPP_ONLY', 'a family: recipient can only be reached on whatsapp');
}

function cancelledByCondition(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | null;
  return e?.name === 'TransactionCanceledException' && (e.CancellationReasons ?? []).some((r) => r?.Code === 'ConditionalCheckFailed');
}

@Injectable()
export class SystemMessagesService {
  private readonly logger = new Logger(SystemMessagesService.name);

  /** Replaced in tests. */
  queue = new MessagingQueue();

  constructor(private readonly ddb: DynamoDBClientService) {}

  /** Queues one system message. Throws `SystemMessageError` on a bad input. */
  async send(context: SystemMessageContext, input: SystemMessageInput, now: Date = new Date()): Promise<SystemSendResult> {
    const tenantId = context?.tenantId;
    if (!tenantId) throw new SystemMessageError('SYSTEM_MESSAGE_TENANT_REQUIRED', 'tenantId is required');
    validateSystemMessage(input);
    let recipients = [...new Set(input.recipients)];
    const sendId = systemSendId(tenantId, input.schoolId, input.source, input.dedupeKey);
    if (!(await academicFlagOn('acadSystemMessages', context.tenantId))) {
      return { status: 'disabled', sendId, recipients: 0 };
    }
    const open = await this.withoutBlocked(tenantId, recipients);
    const withheld = [...new Set([...(input.withheld ?? []), ...recipients.filter((r) => !open.includes(r))])];
    recipients = open;
    const channels: SystemMessageChannel[] = [...new Set<SystemMessageChannel>(input.channels ?? ['in_app'])];
    const notBefore = input.notBefore && input.notBefore > now ? input.notBefore : undefined;
    const pushFields = channels.includes('push') ? await this.pushFields(context, input, notBefore ?? now) : {};
    const message: SystemMessageEntity = {
      tenantId,
      entityKey: EntityKeyBuilder.systemMessage(input.schoolId, sendId),
      entityType: 'SYS_MSG',
      schoolId: input.schoolId,
      sendId,
      source: input.source,
      category: input.category,
      title: clean(input.title),
      body: clean(input.body),
      ...(input.pushTitle ? { pushTitle: input.pushTitle } : {}),
      ...(input.link ? { link: input.link } : {}),
      ...(input.studentId ? { studentId: input.studentId } : {}),
      ...(input.studentId && input.studentFirstName && clean(input.studentFirstName) ? { studentFirstName: clean(input.studentFirstName) } : {}),
      channels,
      recipientCount: recipients.length,
      ...(withheld.length ? { withheldNoContact: withheld } : {}),
      createdAt: now.toISOString(),
      ...(notBefore ? { notBefore: notBefore.toISOString() } : {}),
      ...pushFields,
      ttl: expiresAt(now.toISOString(), input.retentionDays),
    };
    const item = fanoutItem(tenantId, { schoolId: input.schoolId, sendRef: `send:${sendId}`, recipients, channels }, now, notBefore);
    const table = this.ddb.getTableName();
    try {
      await this.ddb.transactWrite(this.ddb.getSystemClient(), [
        { Put: { TableName: table, Item: message, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        ...(recipients.length ? [fanoutTransactPut(table, item)] : []),
      ]);
    } catch (err) {
      if (cancelledByCondition(err)) return { status: 'duplicate', sendId, recipients: recipients.length };
      throw err;
    }
    if (recipients.length) await this.queue.dispatch(item, now);
    this.logger.log({ action: 'system_message.queued', source: input.source, category: input.category, sendId, recipients: recipients.length, withheldNoContact: withheld.length, channels, deferred: !!notBefore });
    return { status: 'queued', sendId, recipients: recipients.length };
  }

  /** Drops a guardian stopped on any child's record. A failed read throws, so nothing is sent. */
  private async withoutBlocked(tenantId: string, recipients: string[]): Promise<string[]> {
    if (!recipients.some((r) => r.startsWith('guardian:'))) return recipients;
    const block = await loadContactBlock(this.ddb, tenantId);
    return recipients.filter((r) => !(r.startsWith('guardian:') && block.login(r.slice('guardian:'.length))));
  }

  /** How the push of this send treats quiet hours, decided once at send time with the verified tenant. */
  private async pushFields(context: SystemMessageContext, input: SystemMessageInput, from: Date): Promise<Pick<SystemMessageEntity, 'timeCritical' | 'staleAfter' | 'quietHold' | 'safetyAlert'>> {
    const timeCritical = input.timeCritical ?? TIME_CRITICAL_CATEGORIES.includes(input.category);
    const staleAfter = input.staleAfter
      ?? (timeCritical ? new Date(from.getTime() + (TIME_CRITICAL_STALE_MINUTES[input.category] ?? DEFAULT_STALE_MINUTES) * 60_000) : undefined);
    const quietHold = await academicFlagOn('acadPushQuietHold', context.tenantId);
    return { timeCritical, ...(input.safetyAlert && { safetyAlert: true as const }), ...(staleAfter ? { staleAfter: staleAfter.toISOString() } : {}), ...(quietHold ? { quietHold: true as const } : {}) };
  }

  /**
   * One person's system messages at a school, newest first. A message's
   * student is returned only when `linkedStudents` is given and holds it.
   */
  async inbox(tenantId: string, party: string, schoolId: string, cursor?: string, linkedStudents?: ReadonlySet<string>): Promise<{ items: SystemInboxItem[]; cursor?: string }> {
    const client = this.ddb.getSystemClient();
    const prefix = EntityKeyBuilder.systemInboxPrefix(party, schoolId);
    const start = decodeKey(cursor);
    if (start && (start.tenantId !== tenantId || typeof start.entityKey !== 'string' || !start.entityKey.startsWith(prefix))) {
      throw new SystemMessageError('SYSTEM_INBOX_CURSOR_INVALID', 'cursor does not belong to this inbox');
    }
    const page = await this.ddb.query<SystemInboxEntity>(client, tenantId, prefix, undefined, undefined, undefined, SYSTEM_INBOX_PAGE, start);
    const keys = [...new Set(page.items.map((i) => i.sendId))].map((sendId) => ({ tenantId, entityKey: EntityKeyBuilder.systemMessage(schoolId, sendId) }));
    const messages = new Map((await this.ddb.batchGetItems<SystemMessageEntity>(client, keys)).map((m) => [m.sendId, m]));
    const closed = await this.closedChildren(tenantId, party, [...messages.values()]);
    const items: SystemInboxItem[] = [];
    for (const row of page.items) {
      const m = messages.get(row.sendId);
      const about = m && messageChild(m);
      if (!m || (about && closed.has(about))) continue;
      const student = m.studentId && linkedStudents?.has(m.studentId) ? { studentId: m.studentId, ...(m.studentFirstName ? { studentFirstName: m.studentFirstName } : {}) } : {};
      items.push({ sendId: m.sendId, category: m.category, title: m.title, body: m.body, ...(m.link ? { link: m.link } : {}), ...student, deliveredAt: row.deliveredAt, ...(row.readAt ? { readAt: row.readAt } : {}) });
    }
    return { items, ...(page.hasMore && page.lastEvaluatedKey ? { cursor: page.lastEvaluatedKey } : {}) };
  }

  /** The children among these messages whose record is closed to this adult: what was sent about them before stays unread too. */
  private async closedChildren(tenantId: string, party: string, messages: SystemMessageEntity[]): Promise<Set<string>> {
    if (!party.startsWith('guardian:')) return new Set();
    const userId = party.slice('guardian:'.length);
    const ids = [...new Set(messages.flatMap((m) => messageChild(m) ?? []))];
    const read = async (studentIds: string[]) => new Map((await this.ddb.batchGetItems<Student>(this.ddb.getSystemClient(), studentIds.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.student(id) })))).map((s) => [s.studentId, s]));
    const students = await read(ids);
    const survivors = [...new Set([...students.values()].flatMap((s) => s.mergedIntoStudentId ?? []))];
    const merged = survivors.length ? await read(survivors) : new Map<string, Student>();
    return new Set(ids.filter((id) => {
      const student = students.get(id);
      return userRecordBlocked(merged.get(student?.mergedIntoStudentId ?? '') ?? student, userId);
    }));
  }

  /** Marks one inbox row read; false when the person has no such row. Idempotent. */
  async markRead(tenantId: string, party: string, schoolId: string, sendId: string, deliveredAt: string, now: Date = new Date()): Promise<boolean> {
    if (!SEND_ID_RE.test(sendId) || Number.isNaN(Date.parse(deliveredAt))) return false;
    try {
      await this.ddb.updateItem(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.systemInbox(party, schoolId, deliveredAt, sendId),
        'SET readAt = if_not_exists(readAt, :at)', { ':at': now.toISOString() }, 'attribute_exists(entityKey)');
    } catch (err) {
      if ((err as { name?: string } | null)?.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
    await this.stampMarkerRead(tenantId, party, schoolId, sendId, now);
    return true;
  }

  /**
   * #2360 — copies the first open onto the person's delivery marker, so a
   * delivery read finds it without the inbox row's time. Not behind a
   * switch: only the delivery read (acadBillingMessages) shows it, and opens
   * made before that switch goes on are then known too. Best-effort: the
   * inbox row stays the record of the read.
   */
  private async stampMarkerRead(tenantId: string, party: string, schoolId: string, sendId: string, now: Date): Promise<void> {
    try {
      await this.ddb.updateItem(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.messageDelivery(schoolId, `send:${sendId}`, party),
        'SET readAt = if_not_exists(readAt, :at)', { ':at': now.toISOString() }, 'attribute_exists(entityKey)');
    } catch (err) {
      if ((err as { name?: string } | null)?.name !== 'ConditionalCheckFailedException') {
        this.logger.warn({ action: 'system_message.read_marker_failed', error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}

/**
 * The `in_app` channel for system messages: writes the person's inbox row.
 * Thread messages (`conv:`) keep their own inbox links, so they are skipped.
 */
export class SystemInboxAdapter implements ChannelAdapter {
  readonly channel = 'in_app' as const;

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getTableName'>,
    private readonly now: () => Date = () => new Date(),
    private readonly backoffMs = 100,
  ) {}

  async deliver(target: DeliveryTarget): Promise<ChannelOutcome> {
    if (!target.sendRef.startsWith('send:')) return { status: 'skipped', reason: 'not_a_system_message' };
    if (target.party.startsWith('family:')) return { status: 'skipped', reason: 'whatsapp_only' };
    const sendId = target.sendRef.slice('send:'.length);
    const deliveredAt = this.now().toISOString();
    const row: SystemInboxEntity = {
      tenantId: target.tenantId,
      entityKey: EntityKeyBuilder.systemInbox(target.party, target.schoolId, deliveredAt, sendId),
      entityType: 'SYS_INBOX',
      party: target.party,
      schoolId: target.schoolId,
      sendId,
      deliveredAt,
      ttl: expiresAt(deliveredAt),
    };
    // The person's marker is already claimed, so a chunk retry would skip
    // them: retry the inbox write here before recording a failure.
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.ddb.getSystemClient().send(new PutCommand({ TableName: this.ddb.getTableName(), Item: row }));
        return { status: 'sent' };
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, this.backoffMs * 2 ** attempt));
      }
    }
    throw lastError;
  }
}
